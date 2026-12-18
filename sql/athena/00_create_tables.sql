-- Run once on the engine v3 workgroup (wg-setup). scripts/setup_tables.py replaces ${LAKE}.
-- Athena creates Iceberg format v2 tables, which both engines can read. Stay on v2 while the
-- DuckDB engine is in preview: a v3 table can't be read by engine v3 and can't be downgraded.

CREATE TABLE IF NOT EXISTS ops.movements (
  movement_id bigint,
  client_id   int,
  warehouse   string,
  activity    string,
  day         date,
  units       int
)
PARTITIONED BY (month(day))
LOCATION 's3://${LAKE}/ops/movements/'
TBLPROPERTIES ('table_type' = 'ICEBERG');

CREATE TABLE IF NOT EXISTS ops.labor (
  warehouse   string,
  activity    string,
  day         date,
  hours       double,
  hourly_cost double
)
LOCATION 's3://${LAKE}/ops/labor/'
TBLPROPERTIES ('table_type' = 'ICEBERG');

CREATE TABLE IF NOT EXISTS ops.rates (
  client_id  int,
  activity   string,
  valid_from date,
  unit_price double
)
LOCATION 's3://${LAKE}/ops/rates/'
TBLPROPERTIES ('table_type' = 'ICEBERG');

CREATE TABLE IF NOT EXISTS ops.daily_activity (
  client_id int,
  warehouse string,
  activity  string,
  day       date,
  units     bigint
)
LOCATION 's3://${LAKE}/ops/daily_activity/'
TBLPROPERTIES ('table_type' = 'ICEBERG');
