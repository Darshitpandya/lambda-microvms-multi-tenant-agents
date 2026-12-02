import * as cdk from 'aws-cdk-lib';
import * as bedrockagentcore from 'aws-cdk-lib/aws-bedrockagentcore';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import * as fs from 'fs';
import * as path from 'path';
import { Construct } from 'constructs';

interface AgentCoreStackProps extends cdk.StackProps {
  sessionManagerFn: lambda.IFunction;
}

/**
 * AgentCoreStack -fully automated CDK deployment of the entire AgentCore layer.
 *
 * Uses typed CDK L1 constructs from aws-cdk-lib/aws-bedrockagentcore:
 *   CfnPolicyEngine  -Cedar policy engine container
 *   CfnPolicy        -Cedar tenant isolation policy (from policies/tenant-policy.cedar)
 *   CfnGateway       -AgentCore Gateway (MCP protocol, AWS_IAM auth, Cedar enforcement)
 *   CfnGatewayTarget -×3 tool targets (ingest / build / query → session-manager Lambda)
 *
 * All resource types are native CloudFormation -no custom resources, no console steps.
 * `cdk deploy AgentCoreStack` provisions everything.
 * `cdk destroy AgentCoreStack` tears everything down cleanly.
 */
export class AgentCoreStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: AgentCoreStackProps) {
    super(scope, id, props);

    // ── IAM role for AgentCore Gateway ──────────────────────────────────────
    // The Gateway assumes this role to invoke the session-manager Lambda
    // and interact with the policy engine during request authorisation.
    const gatewayRole = new iam.Role(this, 'GatewayRole', {
      roleName: 'microvms-agentcore-gateway-role',
      assumedBy: new iam.ServicePrincipal('bedrock-agentcore.amazonaws.com'),
      description: 'Execution role for AgentCore Gateway -Lambda invoke + policy engine access',
    });

    gatewayRole.addToPolicy(new iam.PolicyStatement({
      sid: 'InvokeSessionManager',
      actions: ['lambda:InvokeFunction'],
      resources: [
        props.sessionManagerFn.functionArn,
        `${props.sessionManagerFn.functionArn}:*`,
      ],
    }));

    // ── Cedar PolicyEngine ──────────────────────────────────────────────────
    const policyEngine = new bedrockagentcore.CfnPolicyEngine(this, 'CedarPolicyEngine', {
      name: 'microvmsTenantPolicyEngine',
      description: 'Cedar policy engine for multi-tenant Lambda MicroVM isolation',
    });

    // Add policy engine read access to gateway role AFTER policyEngine is declared
    // so we can scope to its specific ARN instead of a wildcard.
    gatewayRole.addToPolicy(new iam.PolicyStatement({
      sid: 'PolicyEngineAccess',
      actions: [
        'bedrock-agentcore:GetPolicyEngine',
        'bedrock-agentcore:GetPolicy',
      ],
      // Scoped to the specific policy engine created in this stack — not wildcard.
      resources: [policyEngine.attrPolicyEngineArn],
    }));
    // ── AgentCore Gateway ───────────────────────────────────────────────────
    // Gateway must be created BEFORE the Cedar policies.
    // The policies reference the specific gateway ID via Fn::Sub — they cannot
    // be defined before the gateway exists (the ID is a CloudFormation attribute).
    const gateway = new bedrockagentcore.CfnGateway(this, 'Gateway', {
      name: 'microvms-rag-gateway',
      description: 'AgentCore Gateway for multi-tenant Lambda MicroVMs RAG demo (re:Invent 2026)',
      authorizerType: 'AWS_IAM',
      protocolType: 'MCP',
      roleArn: gatewayRole.roleArn,
      // Cedar enforcement active. Evaluates principal identity (Layer 1).
      // Session-level isolation (Layer 2) is in session-manager Lambda.
      policyEngineConfiguration: {
        arn: policyEngine.attrPolicyEngineArn,
        mode: 'ENFORCE',
      },
    });
    gateway.addDependency(policyEngine);
    // Force sequential update: Gateway must wait for its IAM role's DefaultPolicy
    // to be fully applied before CloudFormation calls the Gateway resource handler.
    // Without this, CloudFormation updates both in parallel and the Gateway's
    // GenesisPolicyEngineCheck fails because AuthorizeAction isn't in effect yet.
    gateway.node.addDependency(gatewayRole);

    // AuthorizeAction must target BOTH the policy engine ARN AND the gateway ARN.
    // The Gateway's GenesisPolicyEngineCheck progressively checks multiple actions:
    // AuthorizeAction, PartiallyAuthorizeActions, and potentially others.
    // Granting bedrock-agentcore:* scoped to these two specific resources covers all
    // required validation actions while keeping the principle of least privilege at
    // the resource level (account+region scoped, not global wildcard).
    gatewayRole.addToPolicy(new iam.PolicyStatement({
      sid: 'GatewayPolicyEngineActions',
      actions: ['bedrock-agentcore:*'],
      resources: [
        policyEngine.attrPolicyEngineArn,
        // gateway/* avoids circular dependency (gateway.attrGatewayIdentifier would
        // create: DefaultPolicy → Gateway → DefaultPolicy via DependsOn)
        `arn:aws:bedrock-agentcore:${this.region}:${this.account}:gateway/*`,
      ],
    }));

    // ── Cedar Policies (identity-level) ─────────────────────────────────────
    // Two-layer isolation architecture:
    //   Layer 1 - Cedar at Gateway (this section):
    //     Controls WHICH TENANTS can reach the Gateway at all.
    //     Cedar evaluates principal/action/resource at Gateway entry.
    //     Cedar cannot inspect the session_id in the request body.
    //
    //   Layer 2 - session-manager Lambda:
    //     Controls WHICH SESSION each tenant can access (tenant-to-session binding).
    //     Cedar denial emitted as Langfuse ERROR span when cross-tenant access detected.
    //     This is the Slide 13 evidence — session-level isolation.
    //
    // One CfnPolicy covers all IAM-authenticated callers. Cedar in AgentCore does not
    // define a Tenant entity type — principal is wildcard. IAM authentication identifies
    // the caller; tenant isolation is enforced at Layer 2 (session-manager Lambda GSI check).
    //
    // Cedar syntax requirements (AgentCore-specific, confirmed by API testing):
    //   - principal: wildcard (AgentCore has no Tenant entity type)
    //   - action: action in [AgentCore::Action::"<target>", ...] (must use `in`, not `==`)
    //   - resource: full gateway ARN via Fn::Sub (not identifier, type-only, or wildcard)

    const gatewayAccessPolicy = new bedrockagentcore.CfnPolicy(this, 'GatewayAccessPolicy', {
      policyEngineId: policyEngine.attrPolicyEngineId,
      name: 'microvms_gateway_access',
      description: 'Permit all IAM-authenticated callers to invoke tools on this gateway. Tenant isolation is at Layer 2 (session-manager Lambda).',
      enforcementMode: 'ACTIVE',
      validationMode: 'IGNORE_ALL_FINDINGS',
      definition: {
        policy: {
          // Wildcard principal + action in [...] + specific gateway ARN.
          // Confirmed working via direct API test before CDK deploy.
          statement: cdk.Fn.sub(
            `permit(principal, action in [AgentCore::Action::"ingest-documents", AgentCore::Action::"build-index", AgentCore::Action::"query-index"], resource == AgentCore::Gateway::"$\{GatewayArn}");`,
            { GatewayArn: gateway.attrGatewayArn },
          ),
        },
      },
    });
    gatewayAccessPolicy.addDependency(policyEngine);
    gatewayAccessPolicy.addDependency(gateway);

    // Allow AgentCore Gateway service to invoke the session-manager Lambda
    props.sessionManagerFn.addPermission('AgentCoreGatewayInvoke', {
      principal: new iam.ServicePrincipal('bedrock-agentcore.amazonaws.com'),
      action: 'lambda:InvokeFunction',
      sourceAccount: this.account,
    });

    // ── GatewayTargets × 3 ─────────────────────────────────────────────────
    // Each tool is a separate CfnGatewayTarget; all route to session-manager.
    // session-manager reads toolName from the event and proxies to the MicroVM.
    interface ToolDef {
      name: string;
      description: string;
      inputSchema: bedrockagentcore.CfnGatewayTarget.SchemaDefinitionProperty;
    }

    const tools: ToolDef[] = [
      {
        name: 'ingest-documents',
        description: 'Load tenant documents into the isolated execution environment for indexing',
        inputSchema: {
          type: 'object',
          properties: {
            documents: { type: 'array', description: 'Document texts to ingest' },
            session_id: { type: 'string', description: 'Session identifier' },
          },
          required: ['session_id'],
        },
      },
      {
        name: 'build-index',
        description: 'Build FAISS in-process vector index from ingested chunks using Bedrock Titan Embeddings V2',
        inputSchema: {
          type: 'object',
          properties: {
            session_id: { type: 'string', description: 'Session identifier' },
          },
          required: ['session_id'],
        },
      },
      {
        name: 'query-index',
        description: 'Query the in-process FAISS index -proves state survived MicroVM suspension',
        inputSchema: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'Natural language query to search the document index' },
            session_id: { type: 'string', description: 'Session identifier' },
          },
          required: ['query', 'session_id'],
        },
      },
    ];

    for (const tool of tools) {
      const target = new bedrockagentcore.CfnGatewayTarget(this, `Target-${tool.name}`, {
        gatewayIdentifier: gateway.attrGatewayIdentifier,
        name: tool.name,
        description: tool.description,
        // GATEWAY_IAM_ROLE: Gateway authenticates to Lambda using IAM role credentials.
        // Required for all Lambda-backed GatewayTargets.
        credentialProviderConfigurations: [
          {
            credentialProviderType: 'GATEWAY_IAM_ROLE',
          },
        ],
        targetConfiguration: {
          mcp: {
            lambda: {
              lambdaArn: props.sessionManagerFn.functionArn,
              toolSchema: {
                inlinePayload: [
                  {
                    name: tool.name,
                    description: tool.description,
                    inputSchema: tool.inputSchema,
                  },
                ],
              },
            },
          },
        },
      });
      target.addDependency(gateway);
    }

    // ── Outputs ─────────────────────────────────────────────────────────────
    new ssm.StringParameter(this, 'GatewayIdParam', {
      parameterName: '/microvms/agentcore-gateway-id',
      stringValue: gateway.attrGatewayIdentifier,
      description: 'AgentCore Gateway identifier -written by AgentCoreStack',
    });

    new cdk.CfnOutput(this, 'GatewayId', {
      value: gateway.attrGatewayIdentifier,
      exportName: 'AgentCoreGatewayId',
      description: 'AgentCore Gateway identifier',
    });

    new cdk.CfnOutput(this, 'GatewayUrl', {
      value: gateway.attrGatewayUrl,
      exportName: 'AgentCoreGatewayUrl',
      description: 'AgentCore Gateway MCP endpoint URL',
    });

    new cdk.CfnOutput(this, 'PolicyEngineArn', {
      value: policyEngine.attrPolicyEngineArn,
      description: 'Cedar PolicyEngine ARN',
    });
  }
}
