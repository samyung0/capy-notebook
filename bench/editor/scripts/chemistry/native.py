"""One trial per process. Exclude imports from the warm measurements."""

import resource
import sys
import time

kind = sys.argv[1]
width = int(sys.argv[2])
start = time.perf_counter()
from rdkit import Chem, rdBase
from rdkit.Chem import rdChemReactions, rdDepictor
from rdkit.Chem.Draw import rdMolDraw2D

examples = (
    "CC(=O)Oc1ccccc1C(=O)O",
    "Cn1c(=O)c2c(ncn2C)n(C)c1=O",
    "CC[C@@H](C)O",
    "C1=CC=C(C=C1)C(O)=O",
)


def render(i):
    drawer = rdMolDraw2D.MolDraw2DCairo(width, width // 2)
    opts = drawer.drawOptions()
    opts.includeMetadata = False
    opts.bondLineWidth = 3 * width / 800
    opts.maxFontSize = round(44 * width / 800)
    if kind == "reaction":
        reaction = rdChemReactions.ReactionFromSmarts(
            "CCO.O=O>>CC(=O)O.O", useSmiles=True
        )
        drawer.DrawReaction(reaction)
    else:
        mol = Chem.MolFromSmiles(examples[i % 4])
        rdDepictor.Compute2DCoords(mol)
        drawer.DrawMolecule(mol)
    drawer.FinishDrawing()
    return drawer.GetDrawingText()


first = render(0)
cold = (time.perf_counter() - start) * 1000
rss = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
assert first.startswith(b"\x89PNG") and len(first) > 1000
assert all(tag not in first for tag in (b"tEXt", b"zTXt", b"iTXt"))
with open(f"{kind}{width}.png", "wb") as output:
    output.write(first)
for i in range(8):
    render(i)
times = []
cpu = time.process_time()
for i in range(80):
    t = time.perf_counter()
    render(i)
    times.append((time.perf_counter() - t) * 1000)
cost = (time.process_time() - cpu) * 1000 / len(times)
times.sort()
print(
    rdBase.rdkitVersion,
    kind,
    width,
    "bytes",
    len(first),
    "cold_ms",
    round(cold, 2),
    "median_ms",
    round(times[40], 2),
    "p95_ms",
    round(times[75], 2),
    "cpu_ms",
    round(cost, 2),
    "first_peak_KiB",
    rss,
    "maxRSS_KiB",
    resource.getrusage(resource.RUSAGE_SELF).ru_maxrss,
)
