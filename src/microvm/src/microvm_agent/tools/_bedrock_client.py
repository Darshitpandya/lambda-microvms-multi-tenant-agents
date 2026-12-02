"""
_bedrock_client.py — Bedrock boto3 client module.

The client is initialised in run_hook and re-established in resume_hook.
Firecracker preserves memory state on suspension but network connections
(boto3 internal connection pool) are stale after checkpoint/restore.
resume_hook.py calls reinit() to create a fresh client.

This is the root cause of the Slide 17 failure:
  Naive design: did not call reinit() in resume_hook
  Result: query_index failed with a connection error on the first Bedrock call after resume
  Fix: always call reinit() in resume_hook before any tool call proceeds
"""
import logging
from typing import Optional
import boto3

logger = logging.getLogger(__name__)

_client: Optional[object] = None
_region: str = 'us-west-2'


def init(region: str = 'us-west-2') -> None:
    """Initialise the Bedrock client. Called from run_hook."""
    global _client, _region
    _region = region
    _client = boto3.client('bedrock-runtime', region_name=region)
    logger.info('Bedrock client initialised in region: %s', region)


def reinit() -> None:
    """
    Re-establish the Bedrock client after MicroVM resume.

    MUST be called in resume_hook.py.
    Firecracker restores memory state but network connections are gone.
    Calling this creates a fresh boto3 client with a new connection pool.

    The naive design (Slide 17) omitted this call.
    The corrected design (Slide 18) always calls this in resume_hook.
    """
    global _client
    _client = boto3.client('bedrock-runtime', region_name=_region)
    logger.info('Bedrock client re-established after MicroVM resume in region: %s', _region)


def get() -> object:
    if _client is None:
        raise RuntimeError('Bedrock client not initialised. run_hook must be called first.')
    return _client
