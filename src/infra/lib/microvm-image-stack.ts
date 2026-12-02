import * as cdk from 'aws-cdk-lib';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Construct } from 'constructs';

interface MicrovmImageStackProps extends cdk.StackProps {
  artifactsBucket: s3.Bucket;
  imageArnParameter: ssm.StringParameter;
}

/**
 * MicrovmImageStack -creates IAM roles needed for MicroVM image build and execution.
 *
 * The actual image build (zip + upload + create-microvm-image) is done by:
 *   scripts/build-microvm-image.ts
 *   demo/03-deploy-microvms.sh
 *
 * This stack only provisions the IAM roles and permissions.
 *
 * IMPORTANT: Deploy this stack ONLY after demo/02-capture-hook-screenshot.sh
 * screenshot is saved. Deploying enables MicroVMs which closes the one-time
 * evidence capture window for Slide 3.
 */
export class MicrovmImageStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: MicrovmImageStackProps) {
    super(scope, id, props);

    // IAM role for MicroVM execution (what the MicroVM itself uses at runtime).
    //
    // Trust principal: lambda.amazonaws.com
    // This matches the service model signing name ("lambda") and is consistent
    // with the Lambda MicroVMs service documentation for execution role assumption.
    // The MicroVM runtime assumes this role to access Bedrock and SSM via SDK calls
    // inside the Python agent. If the trust principal is ever changed by the service,
    // update here and redeploy MicrovmImageStack.
    const microvmExecutionRole = new iam.Role(this, 'MicrovmExecutionRole', {
      roleName: 'microvms-execution-role',
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      description: 'Execution role for Lambda MicroVMs - Bedrock + SSM access',
    });

    // Bedrock Titan Embeddings -scoped to specific model only
    microvmExecutionRole.addToPolicy(new iam.PolicyStatement({
      sid: 'BedrockTitanEmbeddings',
      actions: ['bedrock:InvokeModel'],
      resources: [
        `arn:aws:bedrock:${this.region}::foundation-model/amazon.titan-embed-text-v2:0`,
      ],
    }));

    // SSM read for Langfuse keys injected at run time
    microvmExecutionRole.addToPolicy(new iam.PolicyStatement({
      sid: 'SSMLangfuseKeys',
      actions: ['ssm:GetParameter'],
      resources: [
        `arn:aws:ssm:${this.region}:${this.account}:parameter/microvms/*`,
      ],
    }));

    // DynamoDB write for cost attribution is handled exclusively by
    // lifecycle-handler Lambda (via EventBridge TERMINATED event), which
    // receives the full active_seconds + suspended_seconds from the MicroVM runtime.
    // The MicroVM itself does NOT write to DynamoDB -doing so from terminate_hook.py
    // would produce an incomplete record (no duration data) and create a dual-write
    // race condition. This permission is intentionally absent.

    // S3 read for artifacts (if MicroVM needs to read its own image artifacts)
    props.artifactsBucket.grantRead(microvmExecutionRole);

    // IAM role for image build operations (used by scripts/build-microvm-image.ts)
    const imageBuildRole = new iam.Role(this, 'ImageBuildRole', {
      roleName: 'microvms-image-build-role',
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSLambdaBasicExecutionRole'),
      ],
    });

    imageBuildRole.addToPolicy(new iam.PolicyStatement({
      // Scoped to microvm-image resources in this account — not wildcard.
      actions: [
        'lambda:CreateMicrovmImage',
        'lambda:GetMicrovmImage',
      ],
      resources: [`arn:aws:lambda:${this.region}:${this.account}:microvm-image:*`],
    }));

    imageBuildRole.addToPolicy(new iam.PolicyStatement({
      actions: ['ssm:PutParameter'],
      resources: [
        `arn:aws:ssm:${this.region}:${this.account}:parameter/microvms/image-arn`,
      ],
    }));

    props.artifactsBucket.grantReadWrite(imageBuildRole);

    new cdk.CfnOutput(this, 'MicrovmExecutionRoleArn', {
      value: microvmExecutionRole.roleArn,
      exportName: 'MicrovmExecutionRoleArn',
    });
    new cdk.CfnOutput(this, 'ImageBuildRoleArn', {
      value: imageBuildRole.roleArn,
      exportName: 'ImageBuildRoleArn',
    });
    new cdk.CfnOutput(this, 'ArtifactsBucketName', {
      value: props.artifactsBucket.bucketName,
    });
  }
}
