"""
ingest_documents.py

Accepts a list of document strings and chunks them.
Writes chunks to /tmp/{tenant_id}/chunks/ within the MicroVM filesystem.
The MicroVM's Firecracker boundary ensures these files are never accessible
to other tenants — even if they share the same host hardware.

Langfuse span: name="ingest_documents" (SDK v5 context manager)
"""
import logging
import time
from pathlib import Path
from typing import Any

from .. import observability

logger = logging.getLogger(__name__)

CHUNK_SIZE = 512      # characters
CHUNK_OVERLAP = 64    # characters


def ingest_documents(payload: dict[str, Any]) -> dict[str, Any]:
    """
    Expected payload:
      {
        "documents": ["doc text 1", "doc text 2", ...],
        "session_id": "ws42-contract-review-q4-2026"
      }

    Returns:
      {"doc_count": int, "chunk_count": int, "latency_ms": float}
    """
    documents: list[str] = payload.get('documents', [])
    session_id: str = payload.get('session_id', 'unknown')
    tenant_id = observability.get_tenant_id()

    with observability.observe_tool(
        'ingest_documents',
        input_data={'doc_count': len(documents), 'session_id': session_id},
    ) as span:
        start = time.time()

        # Write chunks to MicroVM-local /tmp — isolated by Firecracker VM boundary
        chunks_dir = Path(f'/tmp/{tenant_id}/chunks')
        chunks_dir.mkdir(parents=True, exist_ok=True)

        all_chunks: list[str] = []
        for doc_idx, doc_text in enumerate(documents):
            chunks = _chunk_text(doc_text, CHUNK_SIZE, CHUNK_OVERLAP)
            for chunk_idx, chunk in enumerate(chunks):
                chunk_file = chunks_dir / f'doc{doc_idx:04d}_chunk{chunk_idx:04d}.txt'
                chunk_file.write_text(chunk, encoding='utf-8')
                all_chunks.append(chunk)

        elapsed_ms = (time.time() - start) * 1000
        result = {
            'doc_count': len(documents),
            'chunk_count': len(all_chunks),
            'latency_ms': round(elapsed_ms, 1),
        }

        span.update(output=result)
        logger.info('ingest_documents: tenant=%s docs=%d chunks=%d',
                    tenant_id, len(documents), len(all_chunks))
        return result


def _chunk_text(text: str, chunk_size: int, overlap: int) -> list[str]:
    """Fixed-size chunking with overlap."""
    chunks = []
    start = 0
    while start < len(text):
        end = min(start + chunk_size, len(text))
        chunks.append(text[start:end])
        start += chunk_size - overlap
    return chunks
