"""Generates synthetic data for a mid-size 3PL: WMS movements, time clock hours and a rate card.

The story is planted on purpose: clients 41-62 are e-commerce brands that ship one unit per
line and got a picking rate about 22% lower than the rest. With labor allocated by activity
they come out with negative margins. Your numbers will differ from the blog post's chart.

Output layout (same as the landing bucket):
  out/wms/movements/day=YYYY-MM-DD/part-0.csv
  out/timeclock/labor/day=YYYY-MM-DD/part-0.csv   (no day column, it comes from the path)
  out/reference/rates.csv
"""
import argparse
import os
from datetime import date, timedelta

import duckdb

ACTIVITIES = {
    # activity: (share of movements, base rate USD per unit, units handled per labor hour)
    "PICKING": (0.50, 0.120, 95),
    "PACKING": (0.12, 0.105, 110),
    "SHIPPING": (0.12, 0.072, 160),
    "RECEIVING": (0.12, 0.082, 140),
    "STORAGE": (0.10, 0.029, 400),
    "VAS": (0.04, 0.380, 30),
}
WAREHOUSES = ["SCL1", "SCL2", "MVD1"]
N_CLIENTS = 62
ECOMMERCE_FROM = 41


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--days", type=int, default=30)
    ap.add_argument("--start", type=date.fromisoformat, default=date(2026, 6, 1))
    ap.add_argument("--rows-per-day", type=int, default=200_000)
    ap.add_argument("--out", default="out")
    ap.add_argument("--seed", type=float, default=0.42)
    args = ap.parse_args()

    con = duckdb.connect()
    con.execute(f"SELECT setseed({args.seed})")

    # activity weights as cumulative thresholds for a CASE expression
    acc, cases = 0.0, []
    for name, (share, _, _) in ACTIVITIES.items():
        acc += share
        cases.append(f"WHEN r < {acc:.4f} THEN '{name}'")
    activity_case = "CASE " + " ".join(cases) + " ELSE 'VAS' END"

    # rate card: one row per client and activity, adjusted every quarter
    os.makedirs(f"{args.out}/reference", exist_ok=True)
    rate_rows = []
    quarters = [date(2026, 4, 1), date(2026, 7, 1), date(2026, 10, 1), date(2027, 1, 1)]
    for client in range(1, N_CLIENTS + 1):
        client_factor = 1.0 + ((client * 37) % 21 - 10) / 100  # +-10% negotiated per client
        for name, (_, base, _) in ACTIVITIES.items():
            price = base * client_factor
            if client >= ECOMMERCE_FROM and name == "PICKING":
                price *= 0.78
            for i, valid_from in enumerate(quarters):
                rate_rows.append((client, name, valid_from.isoformat(), round(price * (1.025 ** i), 4)))
    con.execute("CREATE TABLE rates(client_id INT, activity VARCHAR, valid_from DATE, unit_price DOUBLE)")
    con.executemany("INSERT INTO rates VALUES (?, ?, ?, ?)", rate_rows)
    con.execute(f"COPY rates TO '{args.out}/reference/rates.csv' (HEADER)")

    productivity = " ".join(f"WHEN '{n}' THEN {p}" for n, (_, _, p) in ACTIVITIES.items())

    for i in range(args.days):
        day = args.start + timedelta(days=i)
        weekday_factor = 0.6 if day.weekday() >= 5 else 1.0
        n = int(args.rows_per_day * weekday_factor)
        mov_dir = f"{args.out}/wms/movements/day={day}"
        lab_dir = f"{args.out}/timeclock/labor/day={day}"
        os.makedirs(mov_dir, exist_ok=True)
        os.makedirs(lab_dir, exist_ok=True)

        con.execute(f"""
            CREATE OR REPLACE TABLE m AS
            WITH base AS (
              SELECT i + {i * 10_000_000} AS movement_id,
                     1 + floor({N_CLIENTS} * pow(random(), 1.8))::INT AS client_id,  -- few big, many small
                     random() AS r,
                     random() AS u,
                     (random() * 86399)::INT AS sec
              FROM range({n}) t(i)
            )
            SELECT movement_id, client_id,
                   ['{"','".join(WAREHOUSES)}'][1 + client_id % {len(WAREHOUSES)}] AS warehouse,
                   {activity_case} AS activity,
                   TIMESTAMP '{day} 00:00:00' + to_seconds(sec) AS ts,
                   CASE WHEN client_id >= {ECOMMERCE_FROM} THEN 1
                        ELSE 1 + floor(-ln(1 - u) * 8)::INT END AS units
            FROM base
        """)
        con.execute(f"COPY m TO '{mov_dir}/part-0.csv' (HEADER)")

        # hours = units / productivity, plus 10-20% of idle time, at a loaded cost of USD 9 per hour
        con.execute(f"""
            COPY (
              SELECT warehouse, activity,  -- the day lives in the path (hive partition)
                     round(sum(units) / (CASE activity {productivity} END) * (1.10 + random() * 0.10), 2) AS hours,
                     9.0 AS hourly_cost
              FROM m GROUP BY warehouse, activity
            ) TO '{lab_dir}/part-0.csv' (HEADER)
        """)
        print(f"{day}: {n:,} movements")


if __name__ == "__main__":
    main()
