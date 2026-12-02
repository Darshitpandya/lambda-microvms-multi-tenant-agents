"""
observability.py — Langfuse tracing for the MicroVM agent.

Uses the get_client() + start_as_current_observation() context manager pattern
from the Langfuse Python SDK (pypi package: langfuse >=5.0.0).

Credentials are injected at MicroVM run time via run_hook.py from
runHookPayload. They are never stored in the image or baked into environment
variables at build time.

The SDK reads credentials from environment variables set in run_hook.py:
  LANGFUSE_PUBLIC_KEY
  LANGFUSE_SECRET_KEY
  LANGFUSE_BASE_URL
"""
import logging
import os
from contextlib import contextmanager
from typing import Any, Generator, Optional

from langfuse import get_client

logger = logging.getLogger(__name__)

_tenant_id: Optional[str] = None
_session_id: Optional[str] = None


def init(public_key: str, secret_key: str, base_url: str, tenant_id: str, session_id: str = 'unknown') -> None:
    """
    Initialise Langfuse by setting environment variables.
    Called from run_hook and resume_hook.
    The Langfuse SDK reads credentials from env vars — no constructor args needed.
    """
    global _tenant_id, _session_id
    os.environ['LANGFUSE_PUBLIC_KEY'] = public_key
    os.environ['LANGFUSE_SECRET_KEY'] = secret_key
    os.environ['LANGFUSE_BASE_URL'] = base_url
    _tenant_id = tenant_id
    _session_id = session_id
    logger.info('Langfuse initialised for tenant: %s session: %s', tenant_id, session_id)


def get_tenant_id() -> str:
    if _tenant_id is None:
        raise RuntimeError('Tenant ID not set. run_hook must be called first.')
    return _tenant_id


def get_session_id() -> str:
    return _session_id or 'unknown'


@contextmanager
def observe_tool(
    name: str,
    input_data: Optional[dict[str, Any]] = None,
    metadata: Optional[dict[str, Any]] = None,
) -> Generator[Any, None, None]:
    """
    Context manager for tracing a tool call as a Langfuse span.
    Sets session_id so all MicroVM spans appear in the correct Langfuse session.
    """
    from langfuse import propagate_attributes
    client = get_client()
    combined_metadata = {
        'tenant_id': _tenant_id,
        **(metadata or {}),
    }
    with propagate_attributes(
        session_id=_session_id or 'unknown',
        user_id=_tenant_id or 'unknown',
    ):
        with client.start_as_current_observation(
            as_type='span',
            name=name,
            input=input_data or {},
            metadata=combined_metadata,
        ) as span:
            yield span


@contextmanager
def observe_generation(
    name: str,
    model: str,
    input_data: Optional[dict[str, Any]] = None,
) -> Generator[Any, None, None]:
    """Context manager for tracing a Bedrock model call as a Langfuse generation."""
    from langfuse import propagate_attributes
    client = get_client()
    with propagate_attributes(
        session_id=_session_id or 'unknown',
        user_id=_tenant_id or 'unknown',
    ):
        with client.start_as_current_observation(
            as_type='generation',
            name=name,
            model=model,
            input=input_data or {},
            metadata={'tenant_id': _tenant_id},
        ) as gen:
            yield gen


def flush() -> None:
    """
    Flush all pending Langfuse events.
    Must be called in suspend_hook and terminate_hook before process is frozen/terminated.
    """
    client = get_client()
    client.flush()
    logger.info('Langfuse events flushed')
