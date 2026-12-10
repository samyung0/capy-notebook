"""The board's faces as TrueType files for the picture renderer (plan §4).

Reads every @font-face of the board (src/features/blocksuite/drawingBoard.css),
takes the exact woff2 file the browser loads from node_modules, and writes it
as TTF under crates/picture/fonts/. Notes draw in the app's own "Fustat
Variable" (@fontsource-variable/fustat, the capy style's --font-sans), at the
weights their text takes (NOTE_WEIGHTS), from the same latin file. A variable face is pinned at the weight
its @font-face declares, as Chrome draws it (the declared weight clamps the
`wght` axis), so the renderer's FontStore, which reads a variable font's
default instance only, draws the same outlines and advances. Each package's
licence is copied beside the faces.

Run from anywhere, after `pnpm install`:

    uv run --no-project --with 'fonttools[woff]' python collaboration-rs/crates/picture/scripts/fonts.py
"""

import re
import shutil
from pathlib import Path

from fontTools.ttLib import TTFont
from fontTools.varLib import instancer

CRATE = Path(__file__).resolve().parents[1]
ROOT = CRATE.parents[2]
CSS = ROOT / "src/features/blocksuite/drawingBoard.css"
OUT = CRATE / "fonts"

# A note's text is 500, its headings 600 and 700, bold `bolder` of those: 700,
# and 900, which the face's 200-800 range clamps to 800.
NOTE_URL = "@fontsource-variable/fustat/files/fustat-latin-wght-normal.woff2"
NOTE_WEIGHTS = (500, 600, 700, 800)

FACE = re.compile(r"@font-face\s*{(.*?)}", re.DOTALL)
FIELD = re.compile(r"([a-z-]+)\s*:\s*(.*?);", re.DOTALL)
URL = re.compile(r'url\("([^"]+)"\)\s*format\("([^"]+)"\)')


def faces():
    """Each distinct (file, weight, style) the board declares."""
    seen = {}
    for block in FACE.findall(CSS.read_text()):
        fields = dict(FIELD.findall(block))
        url, fmt = URL.search(fields["src"]).groups()
        weight = int(fields["font-weight"])
        variable = fmt == "woff2-variations"
        # A static file names its own weight (Comic Neue's 700 stands in for 600).
        key = (url, weight if variable else None)
        seen[key] = (url, weight, variable)
    for weight in NOTE_WEIGHTS:
        seen[(NOTE_URL, weight)] = (NOTE_URL, weight, True)
    return seen.values()


def out_name(url, weight, variable):
    stem = Path(url).stem  # fustat-latin-wght-normal, comic-neue-latin-700-italic
    family = stem.split("-latin-")[0]
    style = "italic" if stem.endswith("-italic") else "normal"
    if variable:
        return f"{family}-{weight}-{style}.ttf"
    return f"{family}-{stem.split('-latin-')[1]}.ttf"


def main():
    OUT.mkdir(exist_ok=True)
    licences = set()
    for url, weight, variable in sorted(faces()):
        package = url.split("/files/")[0]
        source = ROOT / "node_modules" / url
        font = TTFont(source)
        font.flavor = None
        if variable:
            font = instancer.instantiateVariableFont(font, {"wght": weight})
        name = out_name(url, weight, variable)
        font.save(OUT / name)
        print(f"{name} <- {url}" + (f" at wght {weight}" if variable else ""))
        licences.add(package)
    for package in sorted(licences):
        target = OUT / "LICENSES" / f"OFL-{package.split('/')[1]}.txt"
        target.parent.mkdir(exist_ok=True)
        shutil.copyfile(ROOT / "node_modules" / package / "LICENSE", target)


if __name__ == "__main__":
    main()
