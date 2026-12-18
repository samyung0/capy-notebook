"""Compare workspace list predicates without changing the serving binary."""

import json
import sys
from pathlib import Path

base = Path(__file__).resolve().parent
store = base.parents[2] / "server/internal/store"
out = Path(sys.argv[1]).resolve()
out.mkdir(parents=True, exist_ok=True)
source = (store / "queries.go").read_text()
probe = (base / "visibility_probe_test.go").read_text()
for method in ("ListMaterialRefs", "WorkspaceHolds"):
    start = source.index("func (s *Store) " + method + "(")
    original = source[start : source.index("\n}", start) + 2]
    if (
        "workspaceMaterialAccess+" not in original
        or "visibleWorkspaceMaterials" not in original
    ):
        raise ValueError(f"Check the workspace predicate in {method}")
    baseline = original.replace(method, method + "PerRow", 1)
    baseline = baseline.replace("workspaceMaterialAccess+", "")
    probe += (
        "\n" + baseline.replace("visibleWorkspaceMaterials", "perRowMaterials") + "\n"
    )

name = "visibility_probe_test.go"
(out / name).write_text(probe)
(out / "overlay.json").write_text(
    json.dumps({"Replace": {str(store / name): str(out / name)}})
)
