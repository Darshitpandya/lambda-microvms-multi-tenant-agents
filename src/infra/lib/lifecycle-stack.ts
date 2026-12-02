import * as cdk from 'aws-cdk-lib';
import * as lambdaNode from 'aws-cdk-lib/aws-lambda-nodejs';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as path from 'path';
import { Construct } from 'constructs';

interface LifecycleStackProps extends cdk.StackProps {
  sessionTable: dynamodb.Table;
  costTable: dynamodb.Table;
  tableEncryptionKey: kms.Key;
}

export class LifecycleStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: LifecycleStackProps) {
    super(scope, id, props);

    // Dead-letter queue for failed lifecycle events — CMK encrypted (consistent with DynamoDB tables).
    // If lifecycle-handler throws (DynamoDB throttle, cold-start timeout, etc.),
    // EventBridge retries twice then parks the event here for investigation.
    const lifecycleDlq = new sqs.Queue(this, 'LifecycleDlq', {
      queueName: 'microvms-lifecycle-dlq',
      retentionPeriod: cdk.Duration.days(14),
      encryption: sqs.QueueEncryption.KMS,
      encryptionMasterKey: props.tableEncryptionKey,
    });

    // Lifecycle handler Lambda
    const lifecycleHandler = new lambdaNode.NodejsFunction(this, 'LifecycleHandler', {
      functionName: 'microvms-lifecycle-handler',
      entry: path.join(__dirname, '../../lambdas/lifecycle-handler/handler.ts'),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_22_X,
      timeout: cdk.Duration.seconds(10),
      memorySize: 128,
      depsLockFilePath: path.join(__dirname, '../../lambdas/lifecycle-handler/package-lock.json'),
      bundling: {
        externalModules: ['@aws-sdk/*'],
        minify: false,
        sourceMap: true,
      },
      environment: {
        SESSION_TABLE_NAME: props.sessionTable.tableName,
        COST_TABLE_NAME: props.costTable.tableName,
        SESSION_TABLE_MICROVM_GSI_NAME: 'microvm-id-index',
        AWS_REGION_NAME: this.region,
        // Lambda MicroVMs pricing rates — set once pricing is published.
        // Active: charged at vCPU + memory rate while running.
        // Suspended: charged at reduced storage rate while checkpointed.
        // cost_usd in DynamoDB = activeSeconds * active_rate + suspendedSeconds * suspended_rate.
        // Rates default to 0 until set — DynamoDB records accumulate durations even when rates are 0.
        MICROVM_ACTIVE_COST_PER_SECOND: process.env.MICROVM_ACTIVE_COST_PER_SECOND ?? '0',
        MICROVM_SUSPENDED_COST_PER_SECOND: process.env.MICROVM_SUSPENDED_COST_PER_SECOND ?? '0',
      },
    });

    props.sessionTable.grantWriteData(lifecycleHandler);
    props.sessionTable.grantReadData(lifecycleHandler);
    props.costTable.grantWriteData(lifecycleHandler);

    // EventBridge rule — capture all Lambda MicroVM lifecycle state changes
    const lifecycleRule = new events.Rule(this, 'MicrovmLifecycleRule', {
      ruleName: 'microvms-lifecycle-events',
      description: 'Capture Lambda MicroVM lifecycle state changes',
      eventPattern: {
        source: ['aws.lambda'],
        detailType: ['Lambda MicroVM State Change'],
        detail: {
          state: ['ACTIVE', 'SUSPENDED', 'RESUMED', 'EXPIRED', 'TERMINATED'],
        },
      },
    });

    lifecycleRule.addTarget(new targets.LambdaFunction(lifecycleHandler, {
      retryAttempts: 2,
      maxEventAge: cdk.Duration.hours(2),
      deadLetterQueue: lifecycleDlq,
    }));

    // ── CloudWatch Alarms ────────────────────────────────────────────────────

    // DLQ depth > 0: lifecycle events are failing — session state may be stale.
    // Most critical alarm: a TERMINATED event in the DLQ means cost data is lost.
    new cloudwatch.Alarm(this, 'LifecycleDlqDepthAlarm', {
      alarmName: 'microvms-lifecycle-dlq-depth',
      alarmDescription: 'Lifecycle events failed and parked in DLQ — session state may be stale. TERMINATED events = cost data lost.',
      metric: lifecycleDlq.metricApproximateNumberOfMessagesVisible({
        period: cdk.Duration.minutes(1),
      }),
      threshold: 1,
      evaluationPeriods: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });

    // Handler error rate — DynamoDB write failures, cold-start timeouts, etc.
    new cloudwatch.Alarm(this, 'LifecycleHandlerErrorAlarm', {
      alarmName: 'microvms-lifecycle-handler-errors',
      alarmDescription: 'Lifecycle handler Lambda errors — check for DynamoDB throttling or cold-start timeouts',
      metric: lifecycleHandler.metricErrors({
        period: cdk.Duration.minutes(1),
        statistic: 'Sum',
      }),
      threshold: 1,
      evaluationPeriods: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });

    new cdk.CfnOutput(this, 'LifecycleDlqUrl', {
      value: lifecycleDlq.queueUrl,
      description: 'DLQ for failed lifecycle events — monitor for stale session state',
    });
  }
}
