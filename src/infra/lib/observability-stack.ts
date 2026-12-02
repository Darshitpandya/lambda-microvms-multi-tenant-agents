import * as cdk from 'aws-cdk-lib';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { Construct } from 'constructs';

interface ObservabilityStackProps extends cdk.StackProps {
  sessionManagerFn: lambda.Function;
}

export class ObservabilityStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: ObservabilityStackProps) {
    super(scope, id, props);

    // Per-tenant log groups
    new logs.LogGroup(this, 'MicrovmLogsWorkspace42', {
      logGroupName: '/microvms/workspace-42',
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    new logs.LogGroup(this, 'MicrovmLogsWorkspace17', {
      logGroupName: '/microvms/workspace-17',
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // X-Ray active tracing on session-manager
    const cfnFn = props.sessionManagerFn.node.defaultChild as lambda.CfnFunction;
    cfnFn.tracingConfig = { mode: 'Active' };

    // ── CloudWatch Metric Filters ────────────────────────────────────────────

    // Cedar identity denial metric filter — fires when Layer 1 Cedar evaluation denies a principal.
    // In the demo, Cedar permits both workspace-42 and workspace-17, so this fires only for
    // genuinely unknown tenants (not the demo scenario). Session ownership denials (Layer 2)
    // are tracked by SESSION_OWNERSHIP_DENIAL_METRIC below.
    const cedarDenialFilter = new logs.MetricFilter(this, 'CedarDenialMetricFilter', {
      logGroup: logs.LogGroup.fromLogGroupName(
        this, 'SessionManagerLogGroup',
        `/aws/lambda/${props.sessionManagerFn.functionName}`,
      ),
      filterPattern: logs.FilterPattern.literal('"CEDAR_IDENTITY_DENIAL"'),
      metricNamespace: 'MicroVMs/Security',
      metricName: 'CedarIdentityDenials',
      metricValue: '1',
      defaultValue: 0,
      unit: cloudwatch.Unit.COUNT,
    });

    // Session ownership denial metric filter — fires when Layer 2 DynamoDB ownership check
    // denies access. This is what fires in the demo (workspace-17 → workspace-42's session).
    const sessionOwnershipDenialFilter = new logs.MetricFilter(this, 'SessionOwnershipDenialMetricFilter', {
      logGroup: logs.LogGroup.fromLogGroupName(
        this, 'SessionManagerLogGroup2',
        `/aws/lambda/${props.sessionManagerFn.functionName}`,
      ),
      filterPattern: logs.FilterPattern.literal('"SESSION_OWNERSHIP_DENIAL"'),
      metricNamespace: 'MicroVMs/Security',
      metricName: 'SessionOwnershipDenials',
      metricValue: '1',
      defaultValue: 0,
      unit: cloudwatch.Unit.COUNT,
    });

    // ── CloudWatch Alarms ────────────────────────────────────────────────────

    // Session-manager error alarm
    new cloudwatch.Alarm(this, 'SessionManagerErrorAlarm', {
      alarmName: 'microvms-session-manager-errors',
      alarmDescription: 'Session-manager Lambda errors — may indicate MicroVM API issues, DynamoDB throttling, or SSM unavailability',
      metric: props.sessionManagerFn.metricErrors({
        period: cdk.Duration.minutes(1),
        statistic: 'Sum',
      }),
      threshold: 3,
      evaluationPeriods: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });

    // Cedar denial spike alarm — more than 10 identity denials in 5 minutes (unknown tenants)
    new cloudwatch.Alarm(this, 'CedarDenialSpikeAlarm', {
      alarmName: 'microvms-cedar-denial-spike',
      alarmDescription: 'More than 10 Cedar identity denials in 5 minutes — potential unauthorized access attempt from unknown tenant',
      metric: cedarDenialFilter.metric({
        period: cdk.Duration.minutes(5),
        statistic: 'Sum',
      }),
      threshold: 10,
      evaluationPeriods: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });

    // Session ownership denial spike alarm — more than 10 session ownership denials in 5 minutes
    new cloudwatch.Alarm(this, 'SessionOwnershipDenialSpikeAlarm', {
      alarmName: 'microvms-session-ownership-denial-spike',
      alarmDescription: 'More than 10 session ownership denials in 5 minutes — potential cross-tenant session enumeration attempt',
      metric: sessionOwnershipDenialFilter.metric({
        period: cdk.Duration.minutes(5),
        statistic: 'Sum',
      }),
      threshold: 10,
      evaluationPeriods: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });

    // Session-manager P99 latency alarm — alerts when tail latency approaches 300s timeout
    // (typical during first MicroVM activation which can take 90+ seconds)
    new cloudwatch.Alarm(this, 'SessionManagerP99LatencyAlarm', {
      alarmName: 'microvms-session-manager-p99-latency',
      alarmDescription: 'Session-manager p99 latency > 240s — approaching Lambda timeout, likely slow MicroVM activation',
      metric: props.sessionManagerFn.metricDuration({
        period: cdk.Duration.minutes(5),
        statistic: 'p99',
      }),
      threshold: 240_000,  // 240 seconds in ms
      evaluationPeriods: 2,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });

    // ── CloudWatch Dashboard ─────────────────────────────────────────────────
    const dashboard = new cloudwatch.Dashboard(this, 'SessionLifecycleDashboard', {
      dashboardName: 'microvms-session-lifecycle',
    });

    const lifecycleWidget = new cloudwatch.GraphWidget({
      title: 'MicroVM Lifecycle Events',
      width: 12,
      height: 6,
      left: [
        new cloudwatch.Metric({
          namespace: 'AWS/Lambda',
          metricName: 'Invocations',
          dimensionsMap: { FunctionName: 'microvms-lifecycle-handler' },
          label: 'Lifecycle Handler Invocations',
          statistic: 'Sum',
          period: cdk.Duration.minutes(1),
        }),
        new cloudwatch.Metric({
          namespace: 'AWS/Lambda',
          metricName: 'Errors',
          dimensionsMap: { FunctionName: 'microvms-lifecycle-handler' },
          label: 'Lifecycle Errors',
          statistic: 'Sum',
          period: cdk.Duration.minutes(1),
          color: '#d62728',
        }),
      ],
    });

    const latencyWidget = new cloudwatch.GraphWidget({
      title: 'Session Manager Latency (p99) — Active vs Resume',
      width: 12,
      height: 6,
      left: [
        new cloudwatch.Metric({
          namespace: 'AWS/Lambda',
          metricName: 'Duration',
          dimensionsMap: { FunctionName: 'microvms-session-manager' },
          label: 'Session Manager p99',
          statistic: 'p99',
          period: cdk.Duration.minutes(1),
        }),
      ],
    });

    // Security denials dashboard widget — shows both Layer 1 (Cedar identity) and Layer 2 (session ownership)
    const cedarDenialWidget = new cloudwatch.GraphWidget({
      title: 'Security Denials — Layer 1 (Cedar identity) + Layer 2 (session ownership)',
      width: 12,
      height: 4,
      left: [
        cedarDenialFilter.metric({
          period: cdk.Duration.minutes(5),
          statistic: 'Sum',
          label: 'Cedar identity denials (L1)',
          color: '#ff7f0e',
        }),
        sessionOwnershipDenialFilter.metric({
          period: cdk.Duration.minutes(5),
          statistic: 'Sum',
          label: 'Session ownership denials (L2)',
          color: '#d62728',
        }),
      ],
    });

    // Log query widget for denial details
    const cedarLogWidget = new cloudwatch.LogQueryWidget({
      title: 'Denial Detail Log — L1 (cedar_identity_denial) + L2 (session_ownership_denial)',
      width: 12,
      height: 4,
      logGroupNames: [`/aws/lambda/${props.sessionManagerFn.functionName}`],
      queryLines: [
        'fields @timestamp, tenantId, sessionId, denyReason, event',
        'filter event in ["CEDAR_IDENTITY_DENIAL", "SESSION_OWNERSHIP_DENIAL"]',
        'sort @timestamp desc',
        'limit 20',
      ],
    });

    dashboard.addWidgets(lifecycleWidget, latencyWidget);
    dashboard.addWidgets(cedarDenialWidget, cedarLogWidget);

    new cdk.CfnOutput(this, 'DashboardUrl', {
      value: `https://us-west-2.console.aws.amazon.com/cloudwatch/home?region=us-west-2#dashboards:name=microvms-session-lifecycle`,
    });
    new cdk.CfnOutput(this, 'LogGroupPrefix', { value: '/microvms/{tenant_id}/{session_id}' });
  }
}
