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

    // ---------- outputs used by the scripts ----------
    new CfnOutput(this, 'LandingBucket', { value: landing.bucketName });
    new CfnOutput(this, 'LakeBucket', { value: lake.bucketName });
  }
}
