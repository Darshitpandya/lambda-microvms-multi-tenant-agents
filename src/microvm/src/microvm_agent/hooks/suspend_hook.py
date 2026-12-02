"""
suspend_hook.py — POST /aws/lambda-microvms/runtime/v1/suspend

Flushes Langfuse, validates index on disk, emits SUSPENDED span.
The SUSPENDED timestamp in this span is the source of Slide 16's evidence.
"""
import logging
import time
from pathlib import Path
from typing import Any

from .. import observability

logger = logging.getLogger(__name__)


def handle_suspend(payload: dict[str, Any]) -> dict[str, Any]:
    tenant_id = observability.get_tenant_id()

    index_path = Path(f'/tmp/{tenant_id}/index.faiss')
    index_exists = index_path.exists()

    # Emit SUSPENDED span — timestamp used in Slide 16 screenshot
    with observability.observe_tool('MicroVM SUSPENDED', input_data={
        'tenant_id': tenant_id,
        'index_on_disk': index_exists,
        'suspended_at': time.time(),
    }) as span:
        span.update(output={'status': 'suspended', 'index_on_disk': index_exists})

    # Flush BEFORE process is frozen by Firecracker
    observability.flush()

    logger.info('MicroVM suspending: tenant=%s index_on_disk=%s', tenant_id, index_exists)
    return {'status': 'ready_to_suspend', 'index_on_disk': index_exists}
