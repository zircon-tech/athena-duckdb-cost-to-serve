-- Margin per client with labor allocated by activity instead of by revenue.
-- Runs the same way on wg-analytics and on a laptop with sql/local/views.sql.
WITH priced AS (
  -- each day takes the latest rate with valid_from <= day
  SELECT d.*, d.units * r.unit_price AS revenue
  FROM ops.daily_activity d
  ASOF JOIN ops.rates r
    ON d.client_id = r.client_id
   AND d.activity  = r.activity
   AND d.day      >= r.valid_from
),
costed AS (
  -- actual hours of each activity, split by units
  SELECT p.*,
         l.hours * l.hourly_cost * p.units
           / sum(p.units) OVER (PARTITION BY p.warehouse, p.activity, p.day) AS cost
  FROM priced p
  JOIN ops.labor l USING (warehouse, activity, day)
)
SELECT client_id,
       round(sum(revenue))                            AS revenue,
       round(sum(cost))                               AS cost,
       round(100 * (1 - sum(cost) / sum(revenue)), 1) AS margin_pct
FROM costed
GROUP BY ALL
ORDER BY margin_pct;
