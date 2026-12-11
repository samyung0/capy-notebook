#!/usr/bin/env python3
"""Prints run.py's records as one table: each case's steps with collab's RSS
and anonymous memory above that case's baseline, the peak (VmHWM) above it,
swap, and the step's detail. A step recorded twice (a case run again) shows
its last record.

    python3 summary.py records.jsonl
"""

import json
import sys

rows = {}
for line in open(sys.argv[1]):
    record = json.loads(line)
    rows[(record["case"], record["step"])] = record

baselines = {case: r for (case, step), r in rows.items() if step == "baseline"}
skip = {"case", "step", "t", "rss", "anon", "hwm", "swap", "children", "child_rss", "cg_current", "cg_peak",
        "host_available", "above", "anon_above"}
print(f"{'case':<17} {'step':<44} {'rss':>6} {'+rss':>6} {'+anon':>6} {'+peak':>6} {'swap':>5}  detail")
for (case, step), r in sorted(rows.items(), key=lambda item: item[1]["t"]):
    base = baselines.get(case, r)
    detail = {k: v for k, v in r.items() if k not in skip}
    print(f"{case:<17} {step[:44]:<44} {r['rss']:6.1f} {r['rss'] - base['rss']:6.1f} "
          f"{r['anon'] - base['anon']:6.1f} {r['hwm'] - base['rss']:6.1f} {r['swap']:5.1f}  "
          f"{json.dumps(detail)[:160] if detail else ''}")
