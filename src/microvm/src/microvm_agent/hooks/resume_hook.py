"""
resume_hook.py — POST /aws/lambda-microvms/runtime/v1/resume

*** THIS IS THE SLIDE 17 FAILURE STORY ***

Naive design: did not call _bedrock_client.reinit() after Firecracker restore.
Result: first Bedrock call after resume fails (stale connection pool).
Fix: always reinit boto3 client in resume_hook.

The RESUMED timestamp in the Langfuse span is the source of Slide 16's evidence.
"""
import logging
import os
import time
from pathlib import Path
from typing import Any

from langfuse import get_client

from .. import observability
from ..tools import _bedrock_client

logger = logging.getLogger(__name__)


def handle_resume(payload: dict[str, Any]) -> dict[str, Any]:
    tenant_id = observability.get_tenant_id()

    # THE CRITICAL FIX — re-establish Bedrock boto3 client after Firecracker restore
    # Firecracker preserves memory + disk. Network connections are gone.
    # Naive design omitted this → query_index fails on first Bedrock call after resume.
    _bedrock_client.reinit()

    # Re-initialise Langfuse client — connections may be stale after Firecracker restore.
    # get_client() reads credentials from env vars set by observability.init() in run_hook.
    _ = get_client()

    index_path = Path(f'/tmp/{tenant_id}/index.faiss')
    index_exists = index_path.exists()

    # Emit RESUMED span — timestamp used in Slide 16 screenshot
    with observability.observe_tool('MicroVM RESUMED', input_data={
        'tenant_id': tenant_id,
        'index_intact': index_exists,
        'resumed_at': time.time(),
    }) as span:
        span.update(output={'status': 'ready', 'index_intact': index_exists})

    logger.info('MicroVM resumed: tenant=%s index_intact=%s', tenant_id, index_exists)
    return {'status': 'ready', 'index_intact': index_exists}
