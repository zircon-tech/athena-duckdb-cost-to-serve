"""Runs a .sql file on wg-analytics, prints the result and what the query cost in DPU."""
import argparse
from pathlib import Path

from common import dpu_cost, results, run


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("sql_file", type=Path)
    ap.add_argument("--workgroup", default="wg-analytics")
    ap.add_argument("--no-cost", action="store_true", help="don't wait for DpuConsumedInMillis")
    args = ap.parse_args()

    q = run(args.sql_file.read_text().strip().rstrip(";"), args.workgroup)
    qid = q["QueryExecutionId"]
    rows = results(qid)
    widths = [max(len(r[i]) for r in rows) for i in range(len(rows[0]))] if rows else []
    for r in rows:
        print("  ".join(v.rjust(w) for v, w in zip(r, widths)))

    if not args.no_cost:
        print("\nwaiting for DPU usage (can take a few minutes during the preview)...")
        dpu_ms, usd = dpu_cost(qid)
        if dpu_ms:
            print(f"{qid}: {dpu_ms:,} DPU-ms, about USD {usd:.5f}")
        else:
            print(f"{qid}: DPU usage not reported yet, check later with get-query-execution")


if __name__ == "__main__":
    main()
