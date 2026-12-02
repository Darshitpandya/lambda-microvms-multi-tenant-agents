"""
test_query_index.py — verifies IndexNotFoundError when index is missing.
This test captures the pre-MicroVM failure mode (Slide 3 hook scenario).
No real Langfuse or AWS credentials needed.
"""
import pytest
import sys
from pathlib import Path
from unittest.mock import patch, MagicMock
from contextlib import contextmanager

sys.path.insert(0, str(Path(__file__).parent.parent / 'src'))


@contextmanager
def _mock_observe_tool(*args, **kwargs):
    span = MagicMock()
    span.update = MagicMock()
    yield span


@contextmanager
def _mock_observe_generation(*args, **kwargs):
    gen = MagicMock()
    gen.update = MagicMock()
    yield gen


@pytest.fixture(autouse=True)
def mock_observability():
    with patch('microvm_agent.observability.get_tenant_id', return_value='test-tenant'), \
         patch('microvm_agent.observability.observe_tool', side_effect=_mock_observe_tool), \
         patch('microvm_agent.observability.observe_generation', side_effect=_mock_observe_generation):
        yield


def test_query_raises_when_index_missing():
    """
    When index.faiss does not exist, query_index must raise FileNotFoundError.

    This is the exact failure mode shown in the Slide 3 hook screenshot:
    Pre-MicroVM execution environment recycled, index gone.
    The error message must contain 'IndexNotFoundError' and
    'Execution environment recycled' to match the Langfuse trace on Slide 3.
    """
    with patch('microvm_agent.tools.query_index.Path') as mock_path_cls:
        mock_index_path = MagicMock()
        mock_index_path.exists.return_value = False  # simulate missing index
        mock_path_cls.return_value = mock_index_path

        from microvm_agent.tools.query_index import query_index
        with pytest.raises(FileNotFoundError) as exc_info:
            query_index({'query': 'liability clauses', 'session_id': 'test-session'})

    error_msg = str(exc_info.value)
    assert 'IndexNotFoundError' in error_msg
    assert 'Execution environment recycled' in error_msg


# ── tenant_id validation tests (security fix: path traversal prevention) ──────

def test_run_hook_rejects_path_traversal():
    """run_hook must reject tenant_id containing path traversal sequences."""
    import importlib
    import microvm_agent.hooks.run_hook as rh
    importlib.reload(rh)

    with pytest.raises(ValueError, match='invalid characters'):
        rh.handle_run({'runHookPayload': '{"tenant_id":"../workspace-17","langfuse_public_key":"pk","langfuse_secret_key":"sk"}'})


def test_run_hook_rejects_slash_in_tenant_id():
    """run_hook must reject tenant_id containing a forward slash."""
    import importlib
    import microvm_agent.hooks.run_hook as rh
    importlib.reload(rh)

    with pytest.raises(ValueError, match='invalid characters'):
        rh.handle_run({'runHookPayload': '{"tenant_id":"workspace/42","langfuse_public_key":"pk","langfuse_secret_key":"sk"}'})


def test_run_hook_rejects_oversized_tenant_id():
    """run_hook must reject tenant_id longer than 64 characters."""
    import importlib
    import microvm_agent.hooks.run_hook as rh
    importlib.reload(rh)

    long_id = 'a' * 65
    with pytest.raises(ValueError, match='invalid characters'):
        rh.handle_run({'runHookPayload': f'{{"tenant_id":"{long_id}","langfuse_public_key":"pk","langfuse_secret_key":"sk"}}'})


def test_run_hook_accepts_valid_tenant_id():
    """run_hook must accept standard workspace ID formats."""
    import importlib
    import microvm_agent.hooks.run_hook as rh
    importlib.reload(rh)

    with patch('microvm_agent.hooks.run_hook.observability') as mock_obs, \
         patch('microvm_agent.hooks.run_hook._bedrock_client'), \
         patch('microvm_agent.tools._token_tracker'):
        mock_obs.observe_tool = _mock_observe_tool
        result = rh.handle_run({'runHookPayload': '{"tenant_id":"workspace-42","langfuse_public_key":"pk","langfuse_secret_key":"sk","session_id":"s1","aws_region":"us-west-2"}'})

    assert result['tenant_id'] == 'workspace-42'
