-- Run queries on Athena from a local DuckDB session (DuckDB 2.0.1, the version the extension targets).
-- Uses your default AWS credential chain.

-- once
CREATE EXTENSION REPOSITORY aws.amazon.com;
INSTALL athena FROM aws.amazon.com;
INSTALL aws;

-- every session
LOAD athena FROM aws.amazon.com;
LOAD aws;
CREATE SECRET athena_creds (TYPE s3, PROVIDER credential_chain);
ATTACH 'arn:aws:athena' AS ath
  (TYPE athena, Region 'us-east-1', WorkGroup 'wg-analytics', Secret 'athena_creds');

-- anything pointing at ath.* runs on Athena and is billed like any other query
SELECT count(*) FROM ath.ops.daily_activity;

-- careful: the extension pushes down what it can and does the rest locally,
-- so an unfiltered SELECT * on a big table downloads the whole table
