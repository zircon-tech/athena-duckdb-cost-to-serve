-- The activity that eats the most margin for each client.
WITH priced AS (
  SELECT d.*, d.units * r.unit_price AS revenue
  FROM ops.daily_activity d
  ASOF JOIN ops.rates r
    ON d.client_id = r.client_id
   AND d.activity  = r.activity
   AND d.day      >= r.valid_from
),
costed AS (
  SELECT p.*,
         l.hours * l.hourly_cost * p.units
           / sum(p.units) OVER (PARTITION BY p.warehouse, p.activity, p.day) AS cost
  FROM priced p
  JOIN ops.labor l USING (warehouse, activity, day)
)
SELECT client_id, activity, round(sum(revenue - cost)) AS contribution
FROM costed
GROUP BY client_id, activity        -- QUALIFY can't be combined with GROUP BY ALL yet
QUALIFY row_number() OVER (PARTITION BY client_id ORDER BY contribution) = 1
ORDER BY contribution;
