#!/usr/bin/env node
import 'source-map-support/register';
import { App } from 'aws-cdk-lib';
import { CostToServeStack } from '../lib/cost-to-serve-stack';

const app = new App();

// Athena powered by DuckDB is in preview in a few regions only. us-east-1 allows the highest DPU caps.
new CostToServeStack(app, 'AthenaDuckdbCostToServe', {
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION ?? 'us-east-1' },
  description: 'Cost-to-serve for a 3PL on Athena powered by DuckDB (companion code for a blog post)',
});
