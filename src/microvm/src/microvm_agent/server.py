"""
server.py — HTTP server on port 8080.

Routes:
  POST /ingest    → tools/ingest_documents
  POST /build     → tools/build_index
  POST /query     → tools/query_index

Lifecycle hooks (called by Lambda MicroVM runtime):
  POST /aws/lambda-microvms/runtime/v1/run       → hooks/run_hook
  POST /aws/lambda-microvms/runtime/v1/suspend   → hooks/suspend_hook
  POST /aws/lambda-microvms/runtime/v1/resume    → hooks/resume_hook
  POST /aws/lambda-microvms/runtime/v1/terminate → hooks/terminate_hook
"""
import json
import logging
from http.server import BaseHTTPRequestHandler, HTTPServer
from typing import Any

from .tools.ingest_documents import ingest_documents
from .tools.build_index import build_index
from .tools.query_index import query_index
from .hooks.run_hook import handle_run
from .hooks.suspend_hook import handle_suspend
from .hooks.resume_hook import handle_resume
from .hooks.terminate_hook import handle_terminate

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger(__name__)

PORT = 8080

ROUTES = {
    'POST /ingest': ingest_documents,
    'POST /build': build_index,
    'POST /query': query_index,
    'POST /aws/lambda-microvms/runtime/v1/run': handle_run,
    'POST /aws/lambda-microvms/runtime/v1/suspend': handle_suspend,
    'POST /aws/lambda-microvms/runtime/v1/resume': handle_resume,
    'POST /aws/lambda-microvms/runtime/v1/terminate': handle_terminate,
    # Image build hook — called when app is ready to be snapshotted.
    # Required when any lifecycle hook (run/resume/suspend/terminate) is enabled.
    'POST /aws/lambda-microvms/runtime/v1/ready': lambda _: {'status': 'ready'},
}


class MicrovmHandler(BaseHTTPRequestHandler):
    def do_POST(self) -> None:
        route_key = f'POST {self.path}'
        handler = ROUTES.get(route_key)

        if handler is None:
            self._respond(404, {'error': f'Route not found: {self.path}'})
            return

        content_length = int(self.headers.get('Content-Length', 0))

        # Enforce a hard body size limit to prevent a crafted oversized request
        # from exhausting MicroVM memory. 16 MB matches the runHookPayload service limit.
        MAX_BODY_BYTES = 16 * 1024 * 1024
        if content_length > MAX_BODY_BYTES:
            self._respond(413, {
                'error': f'Request body too large: {content_length} bytes (max {MAX_BODY_BYTES})',
            })
            return

        body_bytes = self.rfile.read(content_length) if content_length > 0 else b'{}'

        # Debug: log headers and body for lifecycle hook paths.
        # SECURITY: redact the /run hook body — it contains runHookPayload
        # with langfuse_secret_key injected at startup. Never log credentials.
        if '/aws/lambda-microvms/runtime/v1/' in self.path:
            logger.info('HOOK %s headers: %s', self.path, dict(self.headers))
            if '/run' in self.path:
                logger.info('HOOK %s body(%d): [redacted — contains credentials]',
                            self.path, content_length)
            else:
                logger.info('HOOK %s body(%d): %s', self.path, content_length, body_bytes[:500])

        try:
            payload: dict[str, Any] = json.loads(body_bytes)
        except json.JSONDecodeError:
            self._respond(400, {'error': 'Invalid JSON body'})
            return

        try:
            result = handler(payload)
            self._respond(200, result)
        except Exception as exc:
            logger.exception('Handler error for %s: %s', self.path, exc)
            self._respond(500, {'error': str(exc)})

    def _respond(self, status: int, body: dict[str, Any]) -> None:
        response = json.dumps(body).encode()
        self.send_response(status)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(response)))
        self.end_headers()
        self.wfile.write(response)

    def log_message(self, fmt: str, *args: Any) -> None:
        logger.info(fmt, *args)


def run() -> None:
    logger.info('Starting MicroVM agent server on port %d', PORT)
    server = HTTPServer(('0.0.0.0', PORT), MicrovmHandler)
    server.serve_forever()


if __name__ == '__main__':
    run()
