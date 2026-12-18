"""Runs the nightly load state machine once per day, oldest first, waiting for each one."""
import argparse
import json
import time
from datetime import date, timedelta

import boto3

from common import REGION, stack_outputs


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--start", type=date.fromisoformat, required=True)
    ap.add_argument("--days", type=int, default=30)
    args = ap.parse_args()

    sfn = boto3.client("stepfunctions", region_name=REGION)
    arn = stack_outputs()["LoaderStateMachineArn"]

    for i in range(args.days):
        day = (args.start + timedelta(days=i)).isoformat()
        ex = sfn.start_execution(
            stateMachineArn=arn, name=f"backfill-{day}-{int(time.time())}",
            input=json.dumps({"day": day, "offsetDays": 0}),
        )
        while True:
            status = sfn.describe_execution(executionArn=ex["executionArn"])["status"]
            if status != "RUNNING":
                break
            time.sleep(5)
        print(f"{day}: {status}")
        if status != "SUCCEEDED":
            raise SystemExit("stopping, check the execution in the Step Functions console")


if __name__ == "__main__":
    main()
