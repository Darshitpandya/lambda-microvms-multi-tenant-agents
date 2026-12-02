import * as cdk from 'aws-cdk-lib';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as lambdaNode from 'aws-cdk-lib/aws-lambda-nodejs';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as path from 'path';
import { Construct } from 'constructs';

interface GatewayStackProps extends cdk.StackProps {
  sessionTable: dynamodb.Table;
  imageArnParameter: ssm.IStringParameter;
  langfusePublicKeyParam: ssm.IStringParameter;
  langfuseSecretKeyParam: ssm.IStringParameter;
}

/**
 * GatewayStack -deploys the session-manager Lambda.
 *
 * The AgentCore Gateway, Cedar PolicyEngine, Cedar Policy, and GatewayTargets
 * are all provisioned by AgentCoreStack (src/infra/lib/agentcore-stack.ts)
 * using native CDK L1 constructs from aws-cdk-lib/aws-bedrockagentcore:
 *   CfnPolicyEngine, CfnPolicy, CfnGateway, CfnGatewayTarget
 *
 * AgentCoreStack adds the Lambda resource policy with the correct
 * bedrock-agentcore.amazonaws.com service principal, so this stack
 * does NOT add any resource policy -doing so would either duplicate
 * or conflict with the permission AgentCoreStack already adds.
 */
export class GatewayStack extends cdk.Stack {
  public readonly sessionManagerFn: lambdaNode.NodejsFunction;

  constructor(scope: Construct, id: string, props: GatewayStackProps) {
    super(scope, id, props);

    // Session Manager Lambda -routes tenant tool calls to MicroVM.
    // Uses NodejsFunction (esbuild bundling) so langfuse is bundled automatically.
    this.sessionManagerFn = new lambdaNode.NodejsFunction(this, 'SessionManager', {
      functionName: 'microvms-session-manager',
      entry: path.join(__dirname, '../../lambdas/session-manager/handler.ts'),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_22_X,
      timeout: cdk.Duration.seconds(600),  // 540s waitForActive + 60s tool call overhead
      memorySize: 256,
      // depsLockFilePath tells CDK where the Lambda's project root is.
      // Without this, CDK 2.273+ uses src/infra as projectRoot and rejects
      // the entry path (src/lambdas/session-manager) as "not under root".
      depsLockFilePath: path.join(__dirname, '../../lambdas/session-manager/package-lock.json'),
      bundling: {
        externalModules: ['@aws-sdk/*'],
        // Bundle @smithy/signature-v4 — not available in Lambda Node.js 22 runtime
        // (only @aws-sdk/* is pre-installed; @smithy packages are internal to SDK)
        nodeModules: ['langfuse', '@smithy/signature-v4'],
        minify: false,
        sourceMap: true,
      },
      environment: {
        SESSION_TABLE_NAME: props.sessionTable.tableName,
        SESSION_TABLE_GSI_NAME: 'session-id-index',  // used for cross-tenant ownership check
        IMAGE_ARN_PARAM: props.imageArnParameter.parameterName,
        LANGFUSE_PUBLIC_KEY_PARAM: props.langfusePublicKeyParam.parameterName,
        LANGFUSE_SECRET_KEY_PARAM: props.langfuseSecretKeyParam.parameterName,
        // LANGFUSE_BASE_URL: driven from environment at CDK synth time.
        // Local: set in .env (LANGFUSE_BASE_URL=https://us.cloud.langfuse.com)
        // Pipeline: set as a CI/CD environment variable before cdk deploy.
        // Defaults to US cloud — change to https://eu.cloud.langfuse.com for EU.
        LANGFUSE_BASE_URL: process.env.LANGFUSE_BASE_URL ?? 'https://us.cloud.langfuse.com',
        AWS_REGION_NAME: this.region,
        // MicroVM lifecycle configuration.
        // 120s idle timeout — suspends after 2 minutes of inactivity.
        MICROVM_IDLE_TIMEOUT_SECONDS: '120',
        // Stay suspended for up to 8 hours before auto-termination.
        MICROVM_SUSPENDED_DURATION_SECONDS: '28800',
        // Hard session cap — 8 hours (28800s) is the Lambda MicroVMs maximum.
        MICROVM_MAX_DURATION_SECONDS: '28800',
        // Execution role for MicroVMs — needed for Bedrock + SSM access inside MicroVM.
        MICROVM_EXECUTION_ROLE_ARN: `arn:aws:iam::${this.account}:role/microvms-execution-role`,
        // No MICROVM_EGRESS_CONNECTOR_ARN: Lambda MicroVMs have public internet access by
        // default. A VPC egress connector is only needed to route through private VPC resources.
        // See: https://docs.aws.amazon.com/lambda/latest/dg/microvms-networking.html
      },
    });

    props.sessionTable.grantReadWriteData(this.sessionManagerFn);

    this.sessionManagerFn.addToRolePolicy(new iam.PolicyStatement({
      actions: ['ssm:GetParameter'],
      resources: [
        `arn:aws:ssm:${this.region}:${this.account}:parameter/microvms/*`,
      ],
    }));

    this.sessionManagerFn.addToRolePolicy(new iam.PolicyStatement({
      // All Lambda MicroVMs lifecycle operations are authorized against the microvm-image ARN,
      // not just RunMicrovm. The service uses the image ARN as the authorization resource
      // for the full lifecycle (Run, Get, Resume, Terminate, AuthToken).
      // Both microvm-image:* (authorization checks) and microvm:* (instance operations)
      // are included to cover the full lifecycle regardless of service-side changes.
      sid: 'MicrovmLifecycleOps',
      actions: [
        'lambda:RunMicrovm',
        'lambda:ResumeMicrovm',
        'lambda:TerminateMicrovm',
        'lambda:CreateMicrovmAuthToken',
        'lambda:GetMicrovm',
      ],
      resources: [
        `arn:aws:lambda:${this.region}:${this.account}:microvm-image:*`,
        `arn:aws:lambda:${this.region}:${this.account}:microvm:*`,
      ],
    }));

    this.sessionManagerFn.addToRolePolicy(new iam.PolicyStatement({
      // Lambda MicroVMs auto-attaches a managed internet egress connector
      // (arn:...:aws:network-connector:aws-network-connector:INTERNET_EGRESS) to implement
      // the default public internet access described in the documentation. The service
      // requires PassNetworkConnector on this managed resource even though the caller
      // does not explicitly specify it. Scoped to aws-owned connectors only (account=aws).
      sid: 'PassManagedNetworkConnector',
      actions: ['lambda:PassNetworkConnector'],
      resources: [`arn:aws:lambda:${this.region}:aws:network-connector:*`],
    }));

    // NOTE: The Lambda resource policy allowing AgentCore Gateway to invoke this
    // function is added by AgentCoreStack using the correct service principal
    // (bedrock-agentcore.amazonaws.com). Do NOT add a second addPermission here-
    // it would create a duplicate statement with a different, potentially wrong principal.

    new cdk.CfnOutput(this, 'SessionManagerArn', {
      value: this.sessionManagerFn.functionArn,
      exportName: 'SessionManagerArn',
      description: 'session-manager Lambda ARN -consumed by AgentCoreStack for GatewayTarget configuration',
    });

    // Write Lambda ARN to SSM so AgentCoreStack can read it independently
    // of CloudFormation cross-stack exports (avoids deploy order fragility).
    new ssm.StringParameter(this, 'SessionManagerArnParam', {
      parameterName: '/microvms/session-manager-arn',
      stringValue: this.sessionManagerFn.functionArn,
      description: 'session-manager Lambda ARN -read by AgentCoreStack at deploy time',
    });

    new cdk.CfnOutput(this, 'SessionManagerName', {
      value: this.sessionManagerFn.functionName,
    });
  }
}
