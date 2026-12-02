import * as cdk from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { Construct } from 'constructs';

export class StorageStack extends cdk.Stack {
  public readonly sessionTable: dynamodb.Table;
  public readonly costTable: dynamodb.Table;
  public readonly artifactsBucket: s3.Bucket;
  public readonly tableEncryptionKey: kms.Key;
  public readonly imageArnParameter: ssm.StringParameter;
  public readonly langfusePublicKeyParam: ssm.IStringParameter;
  public readonly langfuseSecretKeyParam: ssm.IStringParameter;

  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // ── KMS CMK for DynamoDB tables ─────────────────────────────────────────
    // Single service-level key for session-store and cost-attribution tables.
    //
    // Production note: for strict per-tenant data isolation (GDPR Right to Erasure,
    // tenant offboarding), use a CMK per tenant so you can independently revoke
    // access to a specific tenant's data by disabling their key. For this demo
    // (two tenants, shared operational model) a single service-level key is correct.
    this.tableEncryptionKey = new kms.Key(this, 'TableEncryptionKey', {
      description: 'CMK for microvms-session-store and microvms-cost-attribution DynamoDB tables',
      enableKeyRotation: true,  // annual automatic rotation — required for SOC 2 / ISO 27001
      pendingWindow: cdk.Duration.days(7),  // minimum deletion wait on destroy
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    new kms.Alias(this, 'TableEncryptionKeyAlias', {
      aliasName: 'alias/microvms-tables',
      targetKey: this.tableEncryptionKey,
    });

    // ── Session store ────────────────────────────────────────────────────────
    this.sessionTable = new dynamodb.Table(this, 'SessionTable', {
      tableName: 'microvms-session-store',
      partitionKey: { name: 'tenant_id', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'session_id', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: false },
      // CMK encryption — account-controlled key with annual rotation
      encryption: dynamodb.TableEncryption.CUSTOMER_MANAGED,
      encryptionKey: this.tableEncryptionKey,
    });

    // GSI: cross-tenant session ownership check
    this.sessionTable.addGlobalSecondaryIndex({
      indexName: 'session-id-index',
      partitionKey: { name: 'session_id', type: dynamodb.AttributeType.STRING },
      projectionType: dynamodb.ProjectionType.INCLUDE,
      nonKeyAttributes: ['tenant_id', 'state'],
    });

    // GSI: microvmId → tenant/session reverse lookup for lifecycle events
    this.sessionTable.addGlobalSecondaryIndex({
      indexName: 'microvm-id-index',
      partitionKey: { name: 'microvm_id', type: dynamodb.AttributeType.STRING },
      projectionType: dynamodb.ProjectionType.INCLUDE,
      nonKeyAttributes: ['tenant_id', 'session_id'],
    });

    // ── Cost attribution ─────────────────────────────────────────────────────
    this.costTable = new dynamodb.Table(this, 'CostTable', {
      tableName: 'microvms-cost-attribution',
      partitionKey: { name: 'tenant_id', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'session_id', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      encryption: dynamodb.TableEncryption.CUSTOMER_MANAGED,
      encryptionKey: this.tableEncryptionKey,
    });

    // ── S3 artifacts bucket ───────────────────────────────────────────────────
    this.artifactsBucket = new s3.Bucket(this, 'ArtifactsBucket', {
      bucketName: `microvms-artifacts-${this.account}`,
      versioned: true,
      encryption: s3.BucketEncryption.S3_MANAGED,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });

    // ── SSM parameters ───────────────────────────────────────────────────────
    this.imageArnParameter = new ssm.StringParameter(this, 'ImageArnParam', {
      parameterName: '/microvms/image-arn',
      stringValue: 'PLACEHOLDER',
      description: 'ARN of the built Lambda MicroVM image',
    });

    this.langfusePublicKeyParam = ssm.StringParameter.fromSecureStringParameterAttributes(
      this, 'LangfusePublicKey', { parameterName: '/microvms/langfuse/public-key' }
    );

    this.langfuseSecretKeyParam = ssm.StringParameter.fromSecureStringParameterAttributes(
      this, 'LangfuseSecretKey', { parameterName: '/microvms/langfuse/secret-key' }
    );

    // ── Outputs ──────────────────────────────────────────────────────────────
    new cdk.CfnOutput(this, 'SessionTableName', { value: this.sessionTable.tableName });
    new cdk.CfnOutput(this, 'ArtifactsBucketName', { value: this.artifactsBucket.bucketName });
    new cdk.CfnOutput(this, 'TableEncryptionKeyArn', {
      value: this.tableEncryptionKey.keyArn,
      description: 'CMK ARN for session and cost tables — used for key policy grants',
    });
  }
}
