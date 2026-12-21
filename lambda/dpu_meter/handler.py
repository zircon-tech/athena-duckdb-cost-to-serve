"""Publishes DPU-hours per Athena DuckDB workgroup as a CloudWatch custom metric.

DuckDB workgroups report DPU usage only per query, in GetQueryExecution
(Statistics.DpuConsumedInMillis), and the value shows up a few minutes after the
query finishes. This function runs every 15 minutes and looks at queries that
completed between 20 and 5 minutes ago, so each query is counted once as long as
the schedule keeps its rhythm. It's an approximation for alarms, not billing.
"""
import os
from datetime import datetime, timedelta, timezone

import boto3

athena = boto3.client("athena")
cloudwatch = boto3.client("cloudwatch")

WORKGROUPS = [w for w in os.environ["WORKGROUPS"].split(",") if w]
NAMESPACE = os.environ.get("NAMESPACE", "CostToServe/Athena")
WINDOW_END = timedelta(minutes=5)
WINDOW_START = timedelta(minutes=20)


def _recent_query_ids(workgroup: str, max_pages: int = 5):
    """ListQueryExecutions returns newest first; a few pages cover 15 minutes for this workload."""
    token = None
    for _ in range(max_pages):
        kwargs = {"WorkGroup": workgroup, "MaxResults": 50}
        if token:
            kwargs["NextToken"] = token
        page = athena.list_query_executions(**kwargs)
        yield from page.get("QueryExecutionIds", [])
        token = page.get("NextToken")
        if not token:
            break


def handler(event, context):
    now = datetime.now(timezone.utc)
    start, end = now - WINDOW_START, now - WINDOW_END
    metric_data = []

    for wg in WORKGROUPS:
        dpu_ms_total, queries = 0, 0
        for qid in _recent_query_ids(wg):
            q = athena.get_query_execution(QueryExecutionId=qid)["QueryExecution"]
            done = q["Status"].get("CompletionDateTime")
            if done is None:
                continue
            if done < start:
                break  # older than the window, and the list is newest first
            if done >= end:
                continue  # too recent, DPU may not be reported yet
            dpu_ms = q.get("Statistics", {}).get("DpuConsumedInMillis")
            if dpu_ms:
                dpu_ms_total += dpu_ms
                queries += 1

        metric_data.append(
            {
                "MetricName": "DpuHours",
                "Dimensions": [{"Name": "WorkGroup", "Value": wg}],
                "Timestamp": end,
                "Value": dpu_ms_total / 3_600_000,
                "Unit": "None",
            }
        )
        print(f"{wg}: {queries} queries, {dpu_ms_total / 3_600_000:.4f} DPU-hours")

    if metric_data:
        cloudwatch.put_metric_data(Namespace=NAMESPACE, MetricData=metric_data)
    return {"workgroups": len(metric_data)}
