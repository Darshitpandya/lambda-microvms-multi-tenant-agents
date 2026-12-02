"""
build_index.py

Reads chunks from /tmp/{tenant_id}/chunks/, calls Bedrock Titan Embeddings
to generate vectors concurrently, and builds a FAISS IndexFlatL2 in-process.
Writes the serialised index to /tmp/{tenant_id}/index.faiss.

The index lives in MicroVM memory and on the MicroVM's local disk.
It survives MicroVM suspension (Firecracker preserves memory + disk state).
It does NOT survive MicroVM termination.

Concurrency: ThreadPoolExecutor embeds up to EMBED_WORKERS chunks in parallel.
Boto3 clients are thread-safe for read operations (invoke_model); the module-level
_bedrock_client singleton is shared safely across threads.

Langfuse spans (SDK v5 context manager):
  - "build_index" (outer span)
    - "bedrock-embed-batch" (single generation summarising the full batch)
"""
import json
import logging
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path
from typing import Any

import faiss
import numpy as np

from .. import observability
from . import _bedrock_client
from . import _token_tracker

logger = logging.getLogger(__name__)

EMBEDDING_MODEL_ID = 'amazon.titan-embed-text-v2:0'
EMBEDDING_DIMENSION = 1024  # Titan Embeddings V2 output dimension

# Conservative worker count — stays well within Bedrock Titan Embeddings V2
# default quota (600 RPM / ~10 TPS). At 10 workers each taking ~1-2s per call,
# sustained throughput is ~5-10 TPS.
EMBED_WORKERS = 10


def _embed_one(args: tuple[int, str]) -> tuple[int, list[float]]:
    """Embed a single chunk. Runs in a thread pool — client is thread-safe."""
    idx, chunk = args
    client = _bedrock_client.get()
    response = client.invoke_model(
        modelId=EMBEDDING_MODEL_ID,
        body=json.dumps({'inputText': chunk}),
        contentType='application/json',
        accept='application/json',
    )
    body = json.loads(response['body'].read())
    return idx, body['embedding']


def build_index(payload: dict[str, Any]) -> dict[str, Any]:
    """
    Reads chunks from /tmp/{tenant_id}/chunks/ and builds a FAISS index.

    Expected payload:
      {"session_id": "ws42-contract-review-q4-2026"}

    Returns:
      {"embedding_count": int, "index_size_mb": float, "latency_ms": float}
    """
    session_id: str = payload.get('session_id', 'unknown')
    tenant_id = observability.get_tenant_id()

    with observability.observe_tool(
        'build_index',
        input_data={'session_id': session_id},
    ) as span:
        start = time.time()

        chunks_dir = Path(f'/tmp/{tenant_id}/chunks')
        if not chunks_dir.exists():
            raise FileNotFoundError(
                f'No chunks found for tenant {tenant_id}. Run ingest_documents first.'
            )

        chunk_files = sorted(chunks_dir.glob('*.txt'))
        if not chunk_files:
            raise FileNotFoundError(f'Chunks directory empty for tenant {tenant_id}.')

        chunks = [f.read_text(encoding='utf-8') for f in chunk_files]
        total_input_words = sum(len(c.split()) for c in chunks)
        logger.info('build_index: tenant=%s chunks=%d workers=%d', tenant_id, len(chunks), EMBED_WORKERS)

        # Concurrent Bedrock embedding — results are order-sensitive (must match chunks list).
        # ThreadPoolExecutor submits all chunks; results collected out-of-order then re-sorted.
        with observability.observe_generation(
            'bedrock-embed-batch',
            model=EMBEDDING_MODEL_ID,
            input_data={'chunk_count': len(chunks), 'workers': EMBED_WORKERS},
        ) as gen:
            embeddings_map: dict[int, list[float]] = {}
            with ThreadPoolExecutor(max_workers=EMBED_WORKERS) as pool:
                futures = {pool.submit(_embed_one, (i, chunk)): i for i, chunk in enumerate(chunks)}
                for future in as_completed(futures):
                    idx, embedding = future.result()  # raises on Bedrock error
                    embeddings_map[idx] = embedding

            gen.update(
                output={'embedding_count': len(embeddings_map), 'embedding_dim': EMBEDDING_DIMENSION},
                usage={'input': total_input_words, 'output': 0},
            )

        # Accumulate Bedrock usage for cost attribution at TERMINATED event
        _token_tracker.record_call(total_input_words)

        # Reconstruct in original chunk order
        embeddings = [embeddings_map[i] for i in range(len(chunks))]

        # Build FAISS index in-process
        vectors = np.array(embeddings, dtype=np.float32)
        index = faiss.IndexFlatL2(EMBEDDING_DIMENSION)
        index.add(vectors)

        # Persist index + chunk mapping to MicroVM local disk.
        # Both files survive Firecracker suspension — the entire /tmp filesystem
        # is part of the checkpoint that Firecracker preserves.
        index_dir = Path(f'/tmp/{tenant_id}')
        index_dir.mkdir(parents=True, exist_ok=True)
        faiss.write_index(index, str(index_dir / 'index.faiss'))

        with open(index_dir / 'chunks.json', 'w', encoding='utf-8') as f:
            import json as _json
            _json.dump(chunks, f)

        index_size_mb = (index_dir / 'index.faiss').stat().st_size / (1024 * 1024)
        elapsed_ms = (time.time() - start) * 1000

        result = {
            'embedding_count': len(embeddings),
            'index_size_mb': round(index_size_mb, 3),
            'latency_ms': round(elapsed_ms, 1),
        }

        span.update(output=result)
        logger.info('build_index: tenant=%s embeddings=%d latency_ms=%.0f',
                    tenant_id, len(embeddings), elapsed_ms)
        return result
