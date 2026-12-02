"""
run_hook.py — POST /aws/lambda-microvms/runtime/v1/run

Called by the Lambda MicroVM runtime when a new MicroVM starts.
Sets Langfuse credentials from runHookPayload via os.environ (SDK v5 pattern).
"""
import logging
import os
from typing import Any

from .. import observability
from ..tools import _bedrock_client

logger = logging.getLogger(__name__)


def handle_run(body: dict[str, Any]) -> dict[str, Any]:
    """
    Called by Lambda MicroVMs runtime at startup.

    The runtime sends:
      {"microvmId": "microvm-xxx", "runHookPayload": "{...json string...}"}

    We extract and parse 'runHookPayload' to get the caller's dict.
    """
    import json

    # Unwrap runHookPayload from the outer runtime body
    run_hook_raw = body.get('runHookPayload', '{}')
    payload: dict[str, Any] = json.loads(run_hook_raw) if isinstance(run_hook_raw, str) else run_hook_raw

    tenant_id: str = payload.get('tenant_id', '')
    langfuse_public_key: str = payload.get('langfuse_public_key', '')
    langfuse_secret_key: str = payload.get('langfuse_secret_key', '')
    langfuse_base_url: str = payload.get('langfuse_base_url', 'https://us.cloud.langfuse.com')
    session_id: str = payload.get('session_id', 'unknown')
    aws_region: str = payload.get('aws_region', 'us-west-2')

    logger.info('run_hook: tenant=%s session=%s region=%s', tenant_id, session_id, aws_region)

    if not tenant_id:
        raise ValueError('run_hook: tenant_id is required in runHookPayload')
    if not langfuse_public_key or not langfuse_secret_key:
        raise ValueError('run_hook: Langfuse keys are required in runHookPayload')

    # Sanitize tenant_id before it is used in file paths (/tmp/{tenant_id}/).
    # Allow only alphanumeric, hyphen, and underscore — block path traversal sequences
    # (e.g. "../workspace-17", "/etc/passwd") that could escape /tmp/{tenant_id}/.
    import re
    if not re.match(r'^[a-zA-Z0-9_-]{1,64}$', tenant_id):
        raise ValueError(
            f'run_hook: tenant_id contains invalid characters or exceeds 64 chars: {tenant_id!r}. '
            'Only alphanumeric, hyphen, and underscore are permitted.'
        )

    # Store region in env so hooks that run after (suspend, terminate)
    # can resolve the correct region without hardcoding.
    os.environ['AWS_REGION_NAME'] = aws_region

    # Initialise Langfuse — sets env vars for get_client() and stores session_id
    # so all MicroVM spans appear in the correct Langfuse session
    observability.init(langfuse_public_key, langfuse_secret_key, langfuse_base_url, tenant_id, session_id)

    # Initialise Bedrock boto3 client
    _bedrock_client.init(region=aws_region)

    # Initialise token tracker — tracks Bedrock calls for cost attribution
    from ..tools import _token_tracker
    _token_tracker.init(tenant_id)

    # Emit RUN span — non-fatal: Langfuse network might not be ready yet
    try:
        with observability.observe_tool('MicroVM RUN', input_data={
            'tenant_id': tenant_id, 'session_id': session_id,
        }) as span:
            span.update(output={'status': 'ready'})
    except Exception as obs_err:
        logger.warning('run_hook: Langfuse span failed (non-fatal): %s', obs_err)

    logger.info('MicroVM started: tenant=%s session=%s', tenant_id, session_id)
    return {'status': 'ready', 'tenant_id': tenant_id, 'session_id': session_id}
