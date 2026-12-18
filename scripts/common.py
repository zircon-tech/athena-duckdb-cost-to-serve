"""Small helpers shared by the scripts: stack outputs and running Athena queries."""
import os
import time

import boto3

STACK = os.environ.get("STACK_NAME", "AthenaDuckdbCostToServe")
REGION = os.environ.get("AWS_REGION", os.environ.get("AWS_DEFAULT_REGION", "us-east-1"))
USD_PER_DPU_HOUR = 0.35  # DuckDB engine preview price in us-east-1, check the pricing page

athena = boto3.client("athena", region_name=REGION)


def stack_outputs() -> dict:
    cfn = boto3.client("cloudformation", region_name=REGION)
    stack = cfn.describe_stacks(StackName=STACK)["Stacks"][0]
    return {o["OutputKey"]: o["OutputValue"] for o in stack.get("Outputs", [])}


def split_statements(sql: str) -> list[str]:
    """Splits a .sql file on semicolons at line ends and drops comment-only chunks."""
    parts = []
    for chunk in sql.split(";\n"):
        lines = [l for l in chunk.strip().splitlines() if not l.strip().startswith("--")]
        if "".join(lines).strip():
            parts.append("\n".join(lines).strip().rstrip(";"))
    return parts


def run(sql: str, workgroup: str, database: str = "ops") -> dict:
    """Runs one statement and waits for it. Raises if it fails."""
    qid = athena.start_query_execution(
        QueryString=sql, WorkGroup=workgroup, QueryExecutionContext={"Database": database}
    )["QueryExecutionId"]
    while True:
        q = athena.get_query_execution(QueryExecutionId=qid)["QueryExecution"]
        state = q["Status"]["State"]
        if state in ("SUCCEEDED", "FAILED", "CANCELLED"):
            break
        time.sleep(1)
    if state != "SUCCEEDED":
        raise RuntimeError(f"{state}: {q['Status'].get('StateChangeReason')}\n{sql}")
    return q


def dpu_cost(qid: str, wait_seconds: int = 300) -> tuple[int | None, float | None]:
    """DpuConsumedInMillis shows up a few minutes after the query ends during the preview."""
    deadline = time.time() + wait_seconds
    while time.time() < deadline:
        q = athena.get_query_execution(QueryExecutionId=qid)["QueryExecution"]
        dpu_ms = q.get("Statistics", {}).get("DpuConsumedInMillis")
        if dpu_ms:
            return dpu_ms, dpu_ms / 3_600_000 * USD_PER_DPU_HOUR
        time.sleep(15)
    return None, None


def results(qid: str, max_rows: int = 100) -> list[list[str]]:
    rows = []
    for page in athena.get_paginator("get_query_results").paginate(QueryExecutionId=qid):
        for row in page["ResultSet"]["Rows"]:
            rows.append([c.get("VarCharValue", "") for c in row["Data"]])
            if len(rows) > max_rows:
                return rows
    return rows
