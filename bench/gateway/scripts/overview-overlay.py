"""Build a Go overlay for a disposable loadtest binary or the store fixture."""

import json
import sys
from pathlib import Path

base = Path(__file__).resolve().parent
target = base.parents[2] / "server/internal/store"
out = Path(sys.argv[1]).resolve()
out.mkdir(parents=True, exist_ok=True)
overlay = {}


def patch(file, old, new):
    text = (target / file).read_text()
    if text.count(old) != 1:
        raise ValueError(f"Update the trace hook in {file}")
    (out / file).write_text(text.replace(old, new))
    overlay[str(target / file)] = str(out / file)


patch(
    "store.go",
    "pool, err := pgxpool.New(ctx, dsn)",
    "pool, err := tracedPool(ctx, dsn)",
)
line = (
    "out := LearningOverview{Next: []LearningRow{}, Workspaces: []LearningWorkspace{}}"
)
patch(
    "learning_overview.go",
    line,
    "ctx, finish := traceOverview(ctx)\n\tdefer finish()\n\t" + line,
)
for name in ["overview_trace.go", "overview_trace_test.go"]:
    overlay[str(target / name)] = str(base / name)
(out / "overlay.json").write_text(json.dumps({"Replace": overlay}))
