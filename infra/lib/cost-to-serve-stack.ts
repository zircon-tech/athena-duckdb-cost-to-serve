import * as path from 'path';
import { CfnOutput, Duration, RemovalPolicy, Stack, StackProps } from 'aws-cdk-lib';
import * as athena from 'aws-cdk-lib/aws-athena';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as cwActions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as glue from 'aws-cdk-lib/aws-glue';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as scheduler from 'aws-cdk-lib/aws-scheduler';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as subs from 'aws-cdk-lib/aws-sns-subscriptions';
import * as sfn from 'aws-cdk-lib/aws-stepfunctions';
import * as tasks from 'aws-cdk-lib/aws-stepfunctions-tasks';
import { Construct } from 'constructs';

export const DATABASE = 'ops';
export const WG_SETUP = 'wg-setup';
export const WG_INGEST = 'wg-ingest';
export const WG_ANALYTICS = 'wg-analytics';

export class CostToServeStack extends Stack {
  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, props);

    const alertEmail = this.node.tryGetContext('alertEmail') as string | undefined;
    const dailyDpuHoursAlarm = Number(this.node.tryGetContext('dailyDpuHoursAlarm') ?? 10);

    // ---------- storage ----------
    // Demo settings: buckets are emptied and deleted with the stack.
    const bucketProps: s3.BucketProps = {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      removalPolicy: RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    };
    const landing = new s3.Bucket(this, 'Landing', bucketProps); // raw CSV from the WMS and time clock
    const lake = new s3.Bucket(this, 'Lake', bucketProps); // Iceberg tables
    const results = new s3.Bucket(this, 'Results', {
      ...bucketProps,
      lifecycleRules: [{ expiration: Duration.days(7) }],
    }); // only used by the engine v3 setup workgroup

    new glue.CfnDatabase(this, 'OpsDatabase', {
      catalogId: this.account,
      databaseInput: { name: DATABASE, locationUri: lake.s3UrlForObject('ops/') },
    });

    // ---------- Athena workgroups ----------
    // Engine v3 is only used once, to create the Iceberg tables with plain DDL.
    new athena.CfnWorkGroup(this, 'SetupWorkGroup', {
      name: WG_SETUP,
      recursiveDeleteOption: true,
      workGroupConfiguration: {
        engineVersion: { selectedEngineVersion: 'Athena engine version 3' },
        resultConfiguration: { outputLocation: results.s3UrlForObject('setup/') },
        enforceWorkGroupConfiguration: true,
      },
    });

    // DuckDB engine (preview). The DPU cap goes in the athena-execution-properties classification.
    // Results go to managed query results, so no output location is needed.
    const duckdbWorkGroup = (id: string, name: string, maxDpu: number) => {
      const wg = new athena.CfnWorkGroup(this, id, {
        name,
        recursiveDeleteOption: true,
        workGroupConfiguration: {
          engineVersion: { selectedEngineVersion: 'DuckDB' },
          enforceWorkGroupConfiguration: true,
          publishCloudWatchMetricsEnabled: true,
        },
      });
      // Raw override so this works even if the L1 typings lag behind the API.
      wg.addPropertyOverride('WorkGroupConfiguration.EngineConfiguration', {
        Classifications: [
          { Name: 'athena-execution-properties', Properties: { 'max-dpu-count': String(maxDpu) } },
        ],
      });
      return wg;
    };
    const ingestWg = duckdbWorkGroup('IngestWorkGroup', WG_INGEST, 4);
    const analyticsWg = duckdbWorkGroup('AnalyticsWorkGroup', WG_ANALYTICS, 40);

    // ---------- nightly load ----------
    // Input: {"day": "2026-12-10", "offsetDays": 0} for a backfill, or the scheduled time with
    // offsetDays 1 from EventBridge Scheduler. The date is computed once, here, and never again.
    const dayExpr = "(CAST(substr('{}', 1, 10) AS DATE) - {})";
    const dayArgs = [sfn.JsonPath.stringAt('$.day'), sfn.JsonPath.stringAt('$.offsetDays')];

    const statements: Array<[string, string]> = [
      ['DeleteMovements', `DELETE FROM ${DATABASE}.movements WHERE day = ${dayExpr}`],
      [
        'InsertMovements',
        `INSERT INTO ${DATABASE}.movements
         SELECT CAST(movement_id AS BIGINT), CAST(client_id AS INTEGER), warehouse,
                upper(activity), CAST(ts AS TIMESTAMP)::DATE, CAST(units AS INTEGER)
         FROM read_csv('${landing.s3UrlForObject('wms/movements/day=*/*.csv')}',
                       header = true, all_varchar = true, hive_partitioning = true)
         WHERE CAST(day AS DATE) = ${dayExpr}`,
      ],
      ['DeleteLabor', `DELETE FROM ${DATABASE}.labor WHERE day = ${dayExpr}`],
      [
        'InsertLabor',
        `INSERT INTO ${DATABASE}.labor
         SELECT warehouse, upper(activity), CAST(day AS DATE),
                CAST(hours AS DOUBLE), CAST(hourly_cost AS DOUBLE)
         FROM read_csv('${landing.s3UrlForObject('timeclock/labor/day=*/*.csv')}',
                       header = true, all_varchar = true, hive_partitioning = true)
         WHERE CAST(day AS DATE) = ${dayExpr}`,
      ],
      ['DeleteDaily', `DELETE FROM ${DATABASE}.daily_activity WHERE day = ${dayExpr}`],
      [
        'InsertDaily',
        `INSERT INTO ${DATABASE}.daily_activity
         SELECT client_id, warehouse, activity, day, sum(units)
         FROM ${DATABASE}.movements
         WHERE day = ${dayExpr}
         GROUP BY ALL`,
      ],
    ];

    // The preview accepts one statement per query, so each one is its own .sync task.
    const steps = statements.map(([name, sql]) => {
      const occurrences = sql.split('{}').length - 1;
      const args = Array.from({ length: occurrences / 2 }).flatMap(() => dayArgs);
      return new tasks.AthenaStartQueryExecution(this, name, {
        queryString: sfn.JsonPath.format(sql.replace(/\s+/g, ' '), ...args),
        workGroup: WG_INGEST,
        integrationPattern: sfn.IntegrationPattern.RUN_JOB,
        resultPath: sfn.JsonPath.DISCARD,
      });
    });
    let chain = sfn.Chain.start(steps[0]);
    for (const step of steps.slice(1)) chain = chain.next(step);

    const loader = new sfn.StateMachine(this, 'NightlyLoad', {
      definitionBody: sfn.DefinitionBody.fromChainable(chain),
      timeout: Duration.hours(1),
    });
    loader.node.addDependency(ingestWg);

    // The DuckDB engine reads and writes S3 and Glue with the caller's credentials.
    landing.grantRead(loader);
    lake.grantReadWrite(loader);
    loader.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['glue:GetDatabase', 'glue:GetTable', 'glue:GetTables', 'glue:UpdateTable', 'glue:GetPartitions'],
        resources: [
          `arn:aws:glue:${this.region}:${this.account}:catalog`,
          `arn:aws:glue:${this.region}:${this.account}:database/${DATABASE}`,
          `arn:aws:glue:${this.region}:${this.account}:table/${DATABASE}/*`,
        ],
      }),
    );

    // 02:30 in Montevideo is 05:30 UTC, so scheduled date minus one day is yesterday, local time.
    // Created disabled: enable it after the backfill.
    const schedulerRole = new iam.Role(this, 'SchedulerRole', {
      assumedBy: new iam.ServicePrincipal('scheduler.amazonaws.com'),
    });
    loader.grantStartExecution(schedulerRole);
    new scheduler.CfnSchedule(this, 'NightlySchedule', {
      scheduleExpression: 'cron(30 2 * * ? *)',
      scheduleExpressionTimezone: 'America/Montevideo',
      flexibleTimeWindow: { mode: 'OFF' },
      state: 'DISABLED',
      target: {
        arn: loader.stateMachineArn,
        roleArn: schedulerRole.roleArn,
        input: JSON.stringify({ day: '<aws.scheduler.scheduled-time>', offsetDays: 1 }),
      },
    });

    // ---------- DPU meter and alarm ----------
    // DuckDB workgroups don't publish DPU usage to CloudWatch, and BytesScannedCutoffPerQuery is
    // not enforced. A small Lambda reads DpuConsumedInMillis per query and publishes DPU-hours.
    const meter = new lambda.Function(this, 'DpuMeter', {
      runtime: lambda.Runtime.PYTHON_3_12,
      handler: 'handler.handler',
      code: lambda.Code.fromAsset(path.join(__dirname, '..', '..', 'lambda', 'dpu_meter')),
      timeout: Duration.minutes(5),
      environment: { WORKGROUPS: `${WG_INGEST},${WG_ANALYTICS}`, NAMESPACE: 'CostToServe/Athena' },
    });
    meter.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['athena:ListQueryExecutions', 'athena:GetQueryExecution'],
        resources: [ingestWg, analyticsWg].map(
          (wg) => `arn:aws:athena:${this.region}:${this.account}:workgroup/${wg.name}`,
        ),
      }),
    );
    meter.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['cloudwatch:PutMetricData'],
        resources: ['*'],
        conditions: { StringEquals: { 'cloudwatch:namespace': 'CostToServe/Athena' } },
      }),
    );
    new events.Rule(this, 'DpuMeterEvery15Min', {
      schedule: events.Schedule.rate(Duration.minutes(15)),
      targets: [new targets.LambdaFunction(meter)],
    });

    const topic = new sns.Topic(this, 'Alerts');
    if (alertEmail) topic.addSubscription(new subs.EmailSubscription(alertEmail));

    const alarm = new cloudwatch.Alarm(this, 'AnalyticsDpuAlarm', {
      alarmDescription: `wg-analytics used more than ${dailyDpuHoursAlarm} DPU-hours in a day`,
      metric: new cloudwatch.Metric({
        namespace: 'CostToServe/Athena',
        metricName: 'DpuHours',
        dimensionsMap: { WorkGroup: WG_ANALYTICS },
        statistic: 'Sum',
        period: Duration.days(1),
      }),
      threshold: dailyDpuHoursAlarm,
      evaluationPeriods: 1,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    alarm.addAlarmAction(new cwActions.SnsAction(topic));

    // ---------- outputs used by the scripts ----------
    new CfnOutput(this, 'LandingBucket', { value: landing.bucketName });
    new CfnOutput(this, 'LakeBucket', { value: lake.bucketName });
    new CfnOutput(this, 'LoaderStateMachineArn', { value: loader.stateMachineArn });
  }
}
