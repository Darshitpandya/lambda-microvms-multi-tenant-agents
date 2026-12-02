"""
test_build_index.py — Unit tests for build_index tool.

Uses synthetic document chunks. No real documents. Bedrock calls are mocked.
The code under test writes to /tmp/{tenant_id}/ — tests use an isolated
tenant_id (workspace-test-build) so they don't collide with production data.
"""
import json
import os
import shutil
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch, call

# Set required env vars before importing any microvm_agent modules
os.environ.setdefault('LANGFUSE_PUBLIC_KEY', 'pk-test')
os.environ.setdefault('LANGFUSE_SECRET_KEY', 'sk-test')
os.environ.setdefault('LANGFUSE_BASE_URL', 'https://us.cloud.langfuse.com')

import numpy as np


# ── helpers ───────────────────────────────────────────────────────────────────

TENANT_ID = 'workspace-test-build'
TENANT_TMP = Path(f'/tmp/{TENANT_ID}')
CHUNKS_DIR = TENANT_TMP / 'chunks'
INDEX_PATH = TENANT_TMP / 'index.faiss'

SYNTHETIC_CHUNKS = [
    'Clause 7.2 liability is limited to direct damages only.',
    'Clause 12.1 payment terms are net-30 from invoice date.',
    'Clause 3.4 all IP created belongs exclusively to Client.',
    'Clause 19.0 either party may terminate with 30 days notice.',
    'Clause 22.3 governing law is the state of California.',
]


def _fake_embedding(seed: int = 42, dim: int = 1024) -> list[float]:
    """Returns a deterministic unit-norm fake embedding."""
    rng = np.random.default_rng(seed=seed)
    v = rng.random(dim).astype(np.float32)
    return (v / np.linalg.norm(v)).tolist()


def _bedrock_response(_self: object = None, **kwargs: object) -> MagicMock:
    """Fake boto3 invoke_model response with a valid embedding."""
    body_bytes = json.dumps({'embedding': _fake_embedding()}).encode()
    mock_body = MagicMock()
    mock_body.read.return_value = body_bytes
    resp = MagicMock()
    resp.__getitem__ = lambda s, k: mock_body if k == 'body' else None
    return resp


# ── noop context manager for observe_tool / observe_generation ────────────────

from contextlib import contextmanager


@contextmanager
def _noop_ctx(*_args, **_kwargs):  # type: ignore[misc]
    span = MagicMock()
    span.__enter__ = lambda s: s
    span.__exit__ = MagicMock(return_value=False)
    yield span


# ── test class ────────────────────────────────────────────────────────────────

class TestBuildIndex(unittest.TestCase):

    def setUp(self) -> None:
        # Create tenant chunk files in /tmp — mirrors what build_index.py reads
        CHUNKS_DIR.mkdir(parents=True, exist_ok=True)
        for i, chunk in enumerate(SYNTHETIC_CHUNKS):
            (CHUNKS_DIR / f'chunk_{i:04d}.txt').write_text(chunk, encoding='utf-8')

    def tearDown(self) -> None:
        shutil.rmtree(TENANT_TMP, ignore_errors=True)

    @patch('microvm_agent.tools._bedrock_client.get')
    @patch('microvm_agent.observability.observe_generation', side_effect=_noop_ctx)
    @patch('microvm_agent.observability.observe_tool', side_effect=_noop_ctx)
    @patch('microvm_agent.observability.get_tenant_id', return_value=TENANT_ID)
    def test_creates_index_and_chunks_pkl(
        self, _tid, _observe, _gen, mock_bedrock_get
    ) -> None:
        """build_index writes index.faiss and chunks.json to /tmp/{tenant_id}/."""
        mock_client = MagicMock()
        mock_client.invoke_model.side_effect = _bedrock_response
        mock_bedrock_get.return_value = mock_client

        from microvm_agent.tools.build_index import build_index
        result = build_index({'session_id': 'session-test'})

        self.assertIn('embedding_count', result)
        self.assertGreater(result['embedding_count'], 0)
        self.assertIn('index_size_mb', result)

        self.assertTrue(INDEX_PATH.exists(), f'index.faiss not found at {INDEX_PATH}')
        self.assertTrue((TENANT_TMP / 'chunks.json').exists(), 'chunks.json not found')

    @patch('microvm_agent.tools._bedrock_client.get')
    @patch('microvm_agent.observability.observe_generation', side_effect=_noop_ctx)
    @patch('microvm_agent.observability.observe_tool', side_effect=_noop_ctx)
    @patch('microvm_agent.observability.get_tenant_id', return_value=TENANT_ID)
    def test_bedrock_called_once_per_chunk(
        self, _tid, _observe, _gen, mock_bedrock_get
    ) -> None:
        """build_index calls Bedrock exactly once per chunk (via concurrent ThreadPoolExecutor)."""
        mock_client = MagicMock()
        mock_client.invoke_model.side_effect = _bedrock_response
        mock_bedrock_get.return_value = mock_client

        from microvm_agent.tools.build_index import build_index
        result = build_index({'session_id': 'session-test'})

        # MagicMock.call_count is thread-safe — use it instead of a nonlocal counter
        # which would have race conditions with the ThreadPoolExecutor workers.
        self.assertEqual(
            mock_client.invoke_model.call_count,
            len(SYNTHETIC_CHUNKS),
            f'Expected {len(SYNTHETIC_CHUNKS)} Bedrock calls, got {mock_client.invoke_model.call_count}',
        )
        self.assertEqual(result['embedding_count'], len(SYNTHETIC_CHUNKS))

    @patch('microvm_agent.observability.get_tenant_id', return_value='workspace-empty-test')
    def test_raises_if_no_chunks_dir(self, _tid: MagicMock) -> None:
        """build_index raises FileNotFoundError when the chunks/ directory doesn't exist."""
        # workspace-empty-test has no /tmp directory set up
        shutil.rmtree(f'/tmp/workspace-empty-test', ignore_errors=True)

        from microvm_agent.tools.build_index import build_index

        with self.assertRaises(FileNotFoundError):
            build_index({'session_id': 'session-test'})


if __name__ == '__main__':
    unittest.main()
