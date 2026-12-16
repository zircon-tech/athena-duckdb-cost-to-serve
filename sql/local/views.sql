-- Local DuckDB: same names as the Glue Data Catalog, pointing at the generated sample.
-- Run from the repo root:  duckdb -init sql/local/views.sql
-- Then:                    .read sql/athena/10_cost_to_serve.sql
CREATE SCHEMA IF NOT EXISTS ops;

CREATE OR REPLACE VIEW ops.movements AS
SELECT CAST(movement_id AS BIGINT) AS movement_id, client_id, warehouse,
       upper(activity) AS activity, CAST(ts AS DATE) AS day, units
FROM read_csv('out/wms/movements/day=*/*.csv', header = true, hive_partitioning = false);

CREATE OR REPLACE VIEW ops.daily_activity AS
SELECT client_id, warehouse, activity, day, sum(units) AS units
FROM ops.movements
GROUP BY ALL;

CREATE OR REPLACE VIEW ops.labor AS
SELECT warehouse, upper(activity) AS activity, CAST(day AS DATE) AS day, hours, hourly_cost
FROM read_csv('out/timeclock/labor/day=*/*.csv', header = true, hive_partitioning = true);

CREATE OR REPLACE VIEW ops.rates AS
SELECT client_id, upper(activity) AS activity, CAST(valid_from AS DATE) AS valid_from, unit_price
FROM read_csv('out/reference/rates.csv', header = true);
