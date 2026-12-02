#!/usr/bin/env node
import 'source-map-support/register';
import * as cdk from 'aws-cdk-lib';
import { StorageStack } from '../lib/storage-stack';
import { GatewayStack } from '../lib/gateway-stack';
import { AgentCoreStack } from '../lib/agentcore-stack';
import { LifecycleStack } from '../lib/lifecycle-stack';
import { ObservabilityStack } from '../lib/observability-stack';
import { MicrovmImageStack } from '../lib/microvm-image-stack';

const app = new cdk.App();

// Account and region must be set via environment variables — never hardcode.
//
// demo/00-preflight.sh exports both automatically:
//   export CDK_DEPLOY_ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
//   export CDK_DEPLOY_REGION=us-west-2
//
// Or set manually before running cdk deploy.
const env = {
  account: process.env.CDK_DEPLOY_ACCOUNT ?? process.env.CDK_DEFAULT_ACCOUNT,
  region: process.env.CDK_DEPLOY_REGION ?? process.env.CDK_DEFAULT_REGION ?? 'us-west-2',
};

// 1. Storage — DynamoDB tables, S3 artifacts bucket, SSM Langfuse keys
const storageStack = new StorageStack(app, 'StorageStack', { env });

// 2. Gateway — session-manager Lambda
//    AgentCore Gateway is created in AgentCoreStack (step 3) using
//    AWS::BedrockAgentCore::Gateway — a fully supported CloudFormation resource.
const gatewayStack = new GatewayStack(app, 'GatewayStack', {
  env,
  sessionTable: storageStack.sessionTable,
  imageArnParameter: storageStack.imageArnParameter,
  langfusePublicKeyParam: storageStack.langfusePublicKeyParam,
  langfuseSecretKeyParam: storageStack.langfuseSecretKeyParam,
});
gatewayStack.addStackDependency(storageStack);

// 3. AgentCore — PolicyEngine + Cedar policy + Gateway + GatewayTargets × 3
//    Fully automated: cdk deploy creates everything, cdk destroy tears it down.
//    No manual console steps required.
const agentCoreStack = new AgentCoreStack(app, 'AgentCoreStack', {
  env,
  sessionManagerFn: gatewayStack.sessionManagerFn,
});
agentCoreStack.addStackDependency(gatewayStack);

// 4. Lifecycle — EventBridge rules + lifecycle-handler Lambda
const lifecycleStack = new LifecycleStack(app, 'LifecycleStack', {
  env,
  sessionTable: storageStack.sessionTable,
  costTable: storageStack.costTable,
  tableEncryptionKey: storageStack.tableEncryptionKey,
});
lifecycleStack.addStackDependency(storageStack);

// 5. Observability — CloudWatch log groups, X-Ray, session lifecycle dashboard
const observabilityStack = new ObservabilityStack(app, 'ObservabilityStack', {
  env,
  sessionManagerFn: gatewayStack.sessionManagerFn,
});
observabilityStack.addStackDependency(gatewayStack);

// 6. MicroVM Image — IAM roles for image build and execution
//    *** Deploy ONLY after demo/02-capture-hook-screenshot.sh screenshot is saved ***
//    Deploying this stack enables Lambda MicroVMs, which permanently closes the
//    one-time broken-state evidence capture window (Slide 3).
const microvmImageStack = new MicrovmImageStack(app, 'MicrovmImageStack', {
  env,
  artifactsBucket: storageStack.artifactsBucket,
  imageArnParameter: storageStack.imageArnParameter,
});
microvmImageStack.addStackDependency(storageStack);

app.synth();
