"""
test_ingest_documents.py — uses synthetic documents only, no real content.
Tests the chunking logic and file output without real Langfuse or AWS credentials.
"""
import pytest
import sys
import os
from pathlib import Path
from unittest.mock import patch, MagicMock
from contextlib import contextmanager

# Add src to path for direct import
sys.path.insert(0, str(Path(__file__).parent.parent / 'src'))


@contextmanager
def _mock_observe_tool(*args, **kwargs):
    """Mock context manager for observe_tool."""
    span = MagicMock()
    span.update = MagicMock()
    yield span


@pytest.fixture(autouse=True)
def mock_observability():
    """Mock Langfuse SDK v5 so tests run without real credentials."""
    with patch('microvm_agent.observability.get_tenant_id', return_value='test-tenant'), \
         patch('microvm_agent.observability.observe_tool', side_effect=_mock_observe_tool):
        yield


def test_chunk_text_basic():
    """Chunking should split text into overlapping fixed-size chunks."""
    from microvm_agent.tools.ingest_documents import _chunk_text
    chunks = _chunk_text('A' * 600, chunk_size=512, overlap=64)
    assert len(chunks) == 2
    assert len(chunks[0]) == 512
    assert len(chunks[1]) == 600 - (512 - 64)  # second chunk starts at offset 448


def test_chunk_text_empty():
    """Empty text should return no chunks."""
    from microvm_agent.tools.ingest_documents import _chunk_text
    assert _chunk_text('', 512, 64) == []


def test_chunk_text_short():
    """Text shorter than chunk_size should return one chunk."""
    from microvm_agent.tools.ingest_documents import _chunk_text
    chunks = _chunk_text('short text', 512, 64)
    assert len(chunks) == 1
    assert chunks[0] == 'short text'


def test_ingest_documents_creates_chunks(tmp_path):
    """ingest_documents should write chunks to /tmp/{tenant_id}/chunks/."""
    with patch('microvm_agent.tools.ingest_documents.Path') as mock_path_cls:
        # Route /tmp/test-tenant/chunks to tmp_path
        chunks_dir = tmp_path / 'test-tenant' / 'chunks'

        def path_side_effect(p):
            real = Path(str(p).replace('/tmp/test-tenant', str(tmp_path / 'test-tenant')))
            return real

        mock_path_cls.side_effect = path_side_effect
        mock_path_cls.return_value = chunks_dir

        from microvm_agent.tools.ingest_documents import ingest_documents
        result = ingest_documents({
            'documents': ['Document one. ' * 50, 'Document two. ' * 50],
            'session_id': 'test-session',
        })

    assert result['doc_count'] == 2
    assert result['chunk_count'] > 0
    assert 'latency_ms' in result
