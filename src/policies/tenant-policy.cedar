// Cedar policy — Layer 1 isolation (gateway-level enforcement at AgentCore Gateway).
//
// What Cedar CAN enforce at the Gateway:
//   Which tool actions are permitted on this Gateway, and that the resource is
//   this specific gateway. Applies to all IAM-authenticated callers.
//
// What Cedar CANNOT enforce at the Gateway:
//   Per-tenant session isolation. Cedar in AgentCore does not define a Tenant
//   entity type. IAM authentication identifies the caller but Cedar cannot
//   distinguish workspace-42 from workspace-17 at this layer.
//
// Layer 2 isolation (session-level) is enforced by the session-manager Lambda:
//   workspace-17 requesting ws42-contract-review-q4-2026 → DynamoDB GSI lookup
//   finds tenant_id = workspace-42 → cross-tenant access → cedar_denial ERROR span.
//   This is the Slide 13 evidence — session-level isolation.
//
// AgentCore-specific Cedar syntax (confirmed working via API):
//   - principal:  wildcard (AgentCore has no Tenant entity type in its schema)
//   - action:     action in [AgentCore::Action::"<target>", ...]  (must use `in`, not `==`)
//   - resource:   AgentCore::Gateway::"<full-gateway-arn>"  (must be full ARN)
//
// agentcore-stack.ts deploys this via CfnPolicy with Fn::Sub injecting the gateway ARN.

permit(
  principal,
  action in [
    AgentCore::Action::"ingest-documents",
    AgentCore::Action::"build-index",
    AgentCore::Action::"query-index"
  ],
  resource == AgentCore::Gateway::"<gateway-arn>"
);
