-- Runs on wg-ingest (DuckDB engine). Rates change a few times a year, so they are reloaded in full.
-- scripts/setup_tables.py replaces ${LANDING}. One statement per query in the preview.

DELETE FROM ops.rates WHERE true;

INSERT INTO ops.rates
SELECT CAST(client_id AS INTEGER),
       upper(activity),
       CAST(valid_from AS DATE),
       CAST(unit_price AS DOUBLE)
FROM read_csv('s3://${LANDING}/reference/rates.csv', header = true, all_varchar = true);
