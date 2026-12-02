"""
_token_tracker.py — per-session Bedrock token accounting.

Accumulates input token counts from Bedrock Titan Embeddings V2 calls
across ingest/build/query operations within a single MicroVM session.
Written to /tmp/{tenant_id}/bedrock_usage.json at the end of each call;
read by terminate_hook.py to log final cost-relevant data.

Bedrock Titan Embeddings V2 pricing is per 1,000 input tokens.
Token counts here are approximated from word counts (word ≈ 1.3 tokens on average).
Actual billing uses the byte-based token count from Bedrock's response.
"""
import json
import logging
from pathlib import Path
from typing import Optional

logger = logging.getLogger(__name__)

_tenant_id: Optional[str] = None

# In-memory accumulator — survives Firecracker suspend/resume since
# Firecracker preserves full process memory on checkpoint.
_total_input_tokens: int = 0
_total_bedrock_calls: int = 0


def init(tenant_id: str) -> None:
    global _tenant_id, _total_input_tokens, _total_bedrock_calls
    _tenant_id = tenant_id
    # Try to restore previous counts from disk (in case of cold init after restart)
    _load()


def record_call(input_tokens: int) -> None:
    """Record one Bedrock invoke_model call. Called from build_index and query_index."""
    global _total_input_tokens, _total_bedrock_calls
    _total_input_tokens += input_tokens
    _total_bedrock_calls += 1
    _persist()


def get_summary() -> dict:
    return {
        'bedrock_calls': _total_bedrock_calls,
        'bedrock_input_tokens': _total_input_tokens,
    }


def _persist() -> None:
    if not _tenant_id:
        return
    path = Path(f'/tmp/{_tenant_id}/bedrock_usage.json')
    path.parent.mkdir(parents=True, exist_ok=True)
    try:
        path.write_text(json.dumps(get_summary()), encoding='utf-8')
    except Exception as e:
        logger.warning('token_tracker: failed to persist: %s', e)


def _load() -> None:
    global _total_input_tokens, _total_bedrock_calls
    if not _tenant_id:
        return
    path = Path(f'/tmp/{_tenant_id}/bedrock_usage.json')
    if path.exists():
        try:
            data = json.loads(path.read_text(encoding='utf-8'))
            _total_input_tokens = data.get('bedrock_input_tokens', 0)
            _total_bedrock_calls = data.get('bedrock_calls', 0)
        except Exception:
            pass
