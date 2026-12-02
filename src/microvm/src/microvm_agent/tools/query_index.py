"""
query_index.py — THE STATE-CONTINUITY PROOF CALL.

Reads the FAISS index from /tmp/{tenant_id}/index.faiss.
This file must exist — it was written by build_index.py and must have
survived MicroVM suspension. If it does not exist, this is the failure
mode shown in the hook slide (Slide 3).

Langfuse spans (SDK v5 context manager):
  - "query_index" (outer span)
    - "bedrock-embed-query" (generation for query embedding)
"""
import json
import logging
import time
from pathlib import Path
from typing import Any

import faiss
import numpy as np

from .. import observability
from . import _bedrock_client

logger = logging.getLogger(__name__)

EMBEDDING_MODEL_ID = 'amazon.titan-embed-text-v2:0'
TOP_K = 5


def query_index(payload: dict[str, Any]) -> dict[str, Any]:
    """
    Queries the in-process FAISS index.

    Expected payload:
      {"query": "liability clauses", "session_id": "ws42-contract-review-q4-2026"}

    Returns:
      {"results": [{"text": str, "score": float}], "latency_ms": float}

    Raises:
      FileNotFoundError: if index.faiss not found — state was lost
        (pre-MicroVM failure mode, Slide 3 hook scenario)
    """
    query_text: str = payload.get('query', '')
    session_id: str = payload.get('session_id', 'unknown')
    tenant_id = observability.get_tenant_id()

    with observability.observe_tool(
        'query_index',
        input_data={'query': query_text, 'session_id': session_id},
    ) as span:
        start = time.time()

        index_path = Path(f'/tmp/{tenant_id}/index.faiss')
        chunks_path = Path(f'/tmp/{tenant_id}/chunks.json')

        if not index_path.exists():
            # This is the Slide 3 failure mode.
            # Pre-MicroVM: execution environment recycled, index gone.
            error_msg = (
                f'IndexNotFoundError: vector index not in session context. '
                f'Execution environment recycled between calls. '
                f'Session state lost — index must be rebuilt.'
            )
            span.update(
                output={'error': error_msg},
                level='ERROR',
                status_message=error_msg,
            )
            raise FileNotFoundError(error_msg)

        try:
            # Load FAISS index from MicroVM local disk (survived suspension)
            index = faiss.read_index(str(index_path))
            with open(chunks_path, 'r', encoding='utf-8') as f:
                chunks = json.load(f)

            # Embed query via Bedrock — traced as a nested generation
            client = _bedrock_client.get()
            with observability.observe_generation(
                'bedrock-embed-query',
                model=EMBEDDING_MODEL_ID,
                input_data={'query': query_text},
            ) as gen:
                response = client.invoke_model(
                    modelId=EMBEDDING_MODEL_ID,
                    body=json.dumps({'inputText': query_text}),
                    contentType='application/json',
                    accept='application/json',
                )
                query_embedding = json.loads(response['body'].read())['embedding']
                gen.update(
                    output={'embedding_dim': len(query_embedding)},
                    usage={'input': len(query_text.split()), 'output': 0},
                )

            # Record token usage for cost attribution
            from . import _token_tracker
            _token_tracker.record_call(len(query_text.split()))

            query_vector = np.array([query_embedding], dtype=np.float32)
            distances, indices = index.search(query_vector, TOP_K)

            results = [
                {'text': chunks[idx], 'score': float(dist)}
                for idx, dist in zip(indices[0], distances[0])
                if idx < len(chunks)
            ]

            elapsed_ms = (time.time() - start) * 1000
            result = {'results': results, 'latency_ms': round(elapsed_ms, 1)}

            span.update(output={'result_count': len(results), 'latency_ms': result['latency_ms']})
            logger.info('query_index: tenant=%s results=%d', tenant_id, len(results))
            return result

        except Exception as exc:
            # Record the exception explicitly on the span — the SDK does not auto-capture
            # exceptions propagated through start_as_current_observation context managers.
            # This is critical for Slide 16: the boto3 stale connection error after naive
            # resume must appear in Langfuse with ERROR level for the evidence screenshot.
            error_msg = f'{type(exc).__name__}: {exc}'
            span.update(
                output={'error': error_msg},
                level='ERROR',
                status_message=error_msg,
            )
            # Flush immediately — do not wait for the background thread.
            # The process may suspend or the connection pool may be in a bad state.
            observability.flush()
            logger.error('query_index failed: tenant=%s error=%s', tenant_id, error_msg)
            raise
