"""
terminate_hook.py — POST /aws/lambda-microvms/runtime/v1/terminate

Flush all Langfuse events before the MicroVM process is terminated.

Cost attribution (active_seconds, suspended_seconds, cost_usd) is written by
lifecycle-handler Lambda when it receives the EventBridge TERMINATED event from
the MicroVM runtime. That event carries the authoritative duration data from AWS.

This hook does NOT write to DynamoDB — doing so would produce an incomplete
cost record (no duration data is available at hook time) and create a dual-write
condition with the lifecycle-handler. Single source of truth: lifecycle-handler.
"""
import logging
import time
from typing import Any

from .. import observability

logger = logging.getLogger(__name__)


def handle_terminate(payload: dict[str, Any]) -> dict[str, Any]:
    tenant_id = observability.get_tenant_id()
    session_id: str = payload.get('session_id', 'unknown')

    # Collect Bedrock usage summary before the process is killed.
    from ..tools import _token_tracker  # ..tools = microvm_agent.tools (not hooks.tools)
    bedrock_summary = _token_tracker.get_summary()

    with observability.observe_tool('MicroVM TERMINATED', input_data={
        'tenant_id': tenant_id,
        'session_id': session_id,
        'terminated_at': time.time(),
        **bedrock_summary,
    }) as span:
        span.update(output={'status': 'terminated', **bedrock_summary})

    # Flush all pending Langfuse spans before the process is killed.
    observability.flush()

    logger.info(
        'MicroVM terminated: tenant=%s session=%s bedrock_calls=%d bedrock_input_tokens=%d',
        tenant_id, session_id,
        bedrock_summary['bedrock_calls'],
        bedrock_summary['bedrock_input_tokens'],
    )
    return {'status': 'terminated', 'tenant_id': tenant_id, 'session_id': session_id, **bedrock_summary}
