"""Creates the Iceberg tables (engine v3 workgroup) and loads the rate card (DuckDB workgroup)."""
from pathlib import Path

from common import run, split_statements, stack_outputs

SQL = Path(__file__).resolve().parent.parent / "sql" / "athena"


def main():
    out = stack_outputs()
    ddl = (SQL / "00_create_tables.sql").read_text().replace("${LAKE}", out["LakeBucket"])
    for stmt in split_statements(ddl):
        run(stmt, "wg-setup")
        print("ok:", stmt.splitlines()[0])

    rates = (SQL / "01_load_rates.sql").read_text().replace("${LANDING}", out["LandingBucket"])
    for stmt in split_statements(rates):
        run(stmt, "wg-ingest")
        print("ok:", stmt.splitlines()[0])


if __name__ == "__main__":
    main()
