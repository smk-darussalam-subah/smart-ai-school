#!/usr/bin/env python3
"""Extract the existing reviewed remote rollout body for host provisioning."""
import argparse
import hashlib
from pathlib import Path
import sys
import textwrap

STEP = "      - name: Deploy via SSH\n"
BODY = "          script: |\n"
END = "\n      - name: Notify deployment success\n"


def rollout_body(workflow):
    _, step = workflow.split(STEP, maxsplit=1)
    _, script = step.split(BODY, maxsplit=1)
    script, _ = script.split(END, maxsplit=1)
    result = textwrap.dedent(script).rstrip() + "\n"
    if not result.startswith("set -euo pipefail\n") or not all(
        entry in result for entry in ('WORK_DIR=/opt/diis-staging/smart-ai-school', '--image-inbox "$inbox"',
                                       'python3 "$STAGING_PAIR_ROLLOUT" rollout "$EXPECTED_SHA"')
    ):
        raise ValueError("Unexpected staging worker contract")
    return result.encode()


def main():
    parser = argparse.ArgumentParser(allow_abbrev=False)
    parser.add_argument("workflow", type=Path)
    parser.add_argument("worker", type=Path)
    args = parser.parse_args()
    data = rollout_body(args.workflow.read_text(encoding="utf-8"))
    with args.worker.open("xb") as stream:
        stream.write(data)
    print(hashlib.sha256(data).hexdigest())


if __name__ == "__main__":
    sys.exit(main())
