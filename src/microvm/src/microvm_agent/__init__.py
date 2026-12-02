"""
microvm_agent — runs inside the Lambda MicroVM (Firecracker).

Long-lived HTTP server on port 8080.
Receives tool calls from session-manager Lambda via AgentCore Gateway.
Handles MicroVM lifecycle hooks: run, suspend, resume, terminate.
"""
