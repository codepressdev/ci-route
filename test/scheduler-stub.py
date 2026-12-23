"""Answer /place requests with the ci-runners scheduler's own request parsing and placement decision.

Test helper for test/scheduler.test.mjs. Each stdin line is {"body": <request>, "headroom": {class: n}}
or {"reset": true} for a fresh router, or {"ledger": true} for its saved decisions; each stdout line is {"status": n, "body": <answer>}. Like the
scheduler's /place, a request that validate_request refuses is a 400 that records nothing. Stdlib only;
no network. Loads the runtime from ../../ci-runners/linux, beside this package in the monorepo.
"""

import json
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "ci-runners" / "linux"))

import ci_classes  # noqa: E402
import placement  # noqa: E402

CLASSES = ci_classes.DEFAULT.placement_classes


def fresh_router():
    return placement.PlacementRouter(now=lambda: 1_000_000.0, classes=CLASSES)


ROUTER = fresh_router()


def answer(line):
    global ROUTER
    if line.get("reset"):
        ROUTER = fresh_router()
        return 0, {}
    if line.get("ledger"):
        return 0, {"decisions": sorted(ROUTER.dump()["decisions"]),
                   "promised": {kind: ROUTER.promised(kind) for kind in CLASSES}}
    try:
        request = placement.validate_request(line["body"], CLASSES)
    except ValueError:
        return 400, {"error": "invalid_request"}
    headroom = {kind: 0 for kind in CLASSES} | line.get("headroom", {})
    return 200, ROUTER.place(request, {kind: 0 for kind in CLASSES}, headroom=headroom,
                             running={kind: 0 for kind in CLASSES})


for raw in sys.stdin:
    status, body = answer(json.loads(raw))
    sys.stdout.write(json.dumps({"status": status, "body": body}) + "\n")
    sys.stdout.flush()
