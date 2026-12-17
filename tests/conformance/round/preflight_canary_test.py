#!/usr/bin/env python3
"""Run START's real offline preflight for all nine canary kinds (#2849).

    python3 -I tests/conformance/round/preflight_canary_test.py
"""
import json
from pathlib import Path
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.dont_write_bytecode = True
import start  # noqa: E402


def main():
    tag, sha = "cqmts0", "a" * 40
    result = start.P.make_plan(tag, sha, "canary", None)
    plan = result["plan"]
    rendered = start.RN.render_jobs(plan)
    assert len(rendered) == 9, "the full canary plan must render nine jobs"

    kinds = start.K
    names = sorted({name for permissions in kinds.PERMISSIONS.values() for name in permissions})
    groups = [
        {"name": name, "id": kinds.BROWSER_RUN_WRITE_ID if name == kinds.BROWSER_RUN_WRITE else kinds.fake_id(name),
         "scopes": ["com.cloudflare.api.account"]}
        for name in names
    ]
    kinds_by_lane = {
        lane: start.BK.build(template, kinds.TEST_ACCOUNT, groups)[0]
        for lane, template in result["kinds"].items()
    }
    assert not start.CK.check(plan, result["assign"], kinds_by_lane), "canary kinds check failed"
    kinds_bytes = {lane: (json.dumps(data, indent=2, sort_keys=True) + "\n").encode() for lane, data in kinds_by_lane.items()}
    _, lanes_bytes = start.BC.lanes(tag, None)
    with tempfile.TemporaryDirectory(prefix="preflight-canary-test-") as root:
        try:
            receipt = start.run_preflight(plan, lanes_bytes, kinds_bytes, root)
        except start.Stop as stop:
            print("FAIL full canary preflight: %s detail=%s" % (stop.code, stop.detail or "unlisted"))
            return 1
    assert not start.RN.check_receipt(rendered, receipt["receipt"]["jobs"]), "canary receipt must cover every rendered job"
    print("ok   full canary preflight returns a receipt for all nine jobs")
    return 0


if __name__ == "__main__":
    sys.exit(main())
