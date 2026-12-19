"""Add a plan probe and statement statistics only to the disposable Go harness."""

import json
import sys
from pathlib import Path

base = Path(__file__).resolve().parent
server = base.parents[2] / "server"
out = Path(sys.argv[1]).resolve()
out.mkdir(parents=True, exist_ok=True)
main = server / "cmd/testdb/main.go"
src = main.read_text()
needle = "\n\t\tpostgresImage,\n"
if src.count(needle) != 1:
    raise ValueError("Review the testdb PostgreSQL command")
(out / "main.go").write_text(
    src.replace(
        needle,
        needle
        + """
        "postgres", "-c", "shared_preload_libraries=pg_stat_statements",
        "-c", "pg_stat_statements.track_planning=on",
""",
    )
)
name = "gateway_plans_test.go"
files = {
    str(main): str(out / "main.go"),
    str(server / "internal/store" / name): str(base / name),
}
(out / "overlay.json").write_text(json.dumps({"Replace": files}))
