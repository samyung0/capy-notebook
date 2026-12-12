"""The picture renderer's faces as TrueType files, and what a board may hold
(plan §4, §5a).

    uv run --no-project --with 'fonttools[woff]==4.69.1' python \\
        collaboration-rs/crates/picture/scripts/fonts.py <command>

`board` (after `pnpm install`) instances Google Sans Flex at `ROND 40` and
`wght 300..800` into `src/features/blocksuite/fonts/gsf-soft-*.woff2` (since 2D
canvas and html2canvas ignore `font-variation-settings`), reads every @font-face
of the board (`src/features/blocksuite/drawingBoard.css`), takes the exact woff2
file the browser loads, and writes it as TTF under `crates/picture/fonts/`,
committed. Notes on a board draw in `"Google Sans Flex Soft"` at the weights
their text takes (`NOTE_WEIGHTS`), from the same latin file and its Latin
Extended file kept to the range the package declares (`NOTE_EXT_RANGE`);
standalone formula cards still measure their host strut under Capy's body font
`"Fustat Variable"` at 400 (`APP_URL`). A variable
face is pinned at the weight its @font-face declares, as Chrome draws it (the
declared weight clamps the `wght` axis), so the renderer's FontStore, which
reads a variable font's default instance only, draws the same outlines and
advances. A face with a unicode-range (Noto Sans's Greek, Cyrillic and Latin
Extended, Noto Sans Math) keeps only the characters that range names, as the
browser uses it for those alone. Each package's licence is copied beside the faces.

`server DIR` writes the server's large faces, which live in the collab image
only and never in git (Epo, P5): Noto Sans TC, SC, JP and KR, and Noto Color
Emoji (COLRv1). Each source is fetched from a pinned commit and checked
against its SHA-256. The CJK faces are pinned at 400 and 600, the two weights
the app's own CJK stack draws (src/styles/cjkFont.css: 500 draws Regular, 600
and bolder Semibold), and SC, JP and KR keep only what the faces before them
lack, as the renderer looks for a character in that order. A stamp of the
sources makes a second run with the same pins a no-op. The collab image runs
it at build (collaboration-rs/Dockerfile), the tests before they run
(`pnpm test:collaboration`, CI), into crates/picture/fonts/server (ignored).

`table DIR` writes what a board may hold, from the files themselves, into
src/features/blocksuite/boardCharacters.generated.ts and
crates/picture/src/characters.rs: every character each face a text starts in
draws (the board's, the notes', the labels' Liberation faces), or one of the
faces every text falls back to draws (the Noto faces above and DIR's),
less what the renderer refuses to lay out (right-to-left and complex
scripts, plan §5a), plus the invisible characters shaping hides. A board
holding only these can always be drawn, whatever face its text names.
"""

import hashlib
import json
import re
import shutil
import sys
import unicodedata
import urllib.request
from pathlib import Path

import fontTools
from fontTools import subset
from fontTools.ttLib import TTFont
from fontTools.varLib import instancer

CRATE = Path(__file__).resolve().parents[1]
ROOT = CRATE.parents[2]
CSS = ROOT / "src/features/blocksuite/drawingBoard.css"
OUT = CRATE / "fonts"

BOARD_FONTS = CSS.parent / "fonts"
GSF_PACKAGE = "@fontsource-variable/google-sans-flex"
GSF_AXES = {"ROND": 40, "wght": (300, 400, 800)}
GSF_SOURCES = (
    (
        f"{GSF_PACKAGE}/files/google-sans-flex-latin-rond-normal.woff2",
        BOARD_FONTS / "gsf-soft-latin-wght-normal.woff2",
    ),
    (
        f"{GSF_PACKAGE}/files/google-sans-flex-latin-ext-rond-normal.woff2",
        BOARD_FONTS / "gsf-soft-latin-ext-wght-normal.woff2",
    ),
)

# A board note's text is 400, its headings 600 and 700, bold `bolder` of those:
# 700, and 900, which the face's 300-800 range clamps to 800; its footnote
# numbers and missing-picture cards 400, 500 and 600.
NOTE_URL = "./fonts/gsf-soft-latin-wght-normal.woff2"
NOTE_WEIGHTS = (400, 500, 600, 700, 800)
# The package's own range for it (@fontsource-variable/google-sans-flex/rond.css),
# whose latin rule comes later and so is tried first where the two overlap.
NOTE_EXT_URL = "./fonts/gsf-soft-latin-ext-wght-normal.woff2"
NOTE_EXT_RANGE = (
    "U+0100-02BA,U+02BD-02C5,U+02C7-02CC,U+02CE-02D7,U+02DD-02FF,U+0304,U+0308,"
    "U+0329,U+1D00-1DBF,U+1E00-1E9F,U+1EF2-1EFF,U+2020,U+20A0-20AB,U+20AD-20C4,"
    "U+2113,U+2C60-2C7F,U+A720-A7FF"
)
# Standalone formula cards (`kinds/formula/layout.rs` APP) measure their host
# strut on `document.body`, which uses Capy's body font ("Fustat Variable" 400).
APP_URL = "@fontsource-variable/fustat/files/fustat-latin-wght-normal.woff2"

FACE = re.compile(r"@font-face\s*{(.*?)}", re.DOTALL)
FIELD = re.compile(r"([a-z-]+)\s*:\s*(.*?);", re.DOTALL)
URL = re.compile(r'url\("([^"]+)"\)\s*format\("([^"]+)"\)')


def unicode_range(value):
    """The code points a unicode-range names."""
    points = set()
    for part in value.replace("\n", " ").split(","):
        span = part.strip().removeprefix("U+")
        first, _, last = span.partition("-")
        points.update(range(int(first, 16), int(last or first, 16) + 1))
    return points


def faces():
    """Each distinct (file, weight, style) the board declares, with its range."""
    seen = {}
    for block in FACE.findall(CSS.read_text()):
        fields = dict(FIELD.findall(block))
        url, fmt = URL.search(fields["src"]).groups()
        weight = int(fields["font-weight"])
        variable = fmt == "woff2-variations"
        points = fields.get("unicode-range")
        # A static file names its own weight (Comic Neue's 700 stands in for 600).
        key = (url, weight if variable else None)
        seen[key] = (url, weight, variable, points)
    for weight in NOTE_WEIGHTS:
        seen[(NOTE_URL, weight)] = (NOTE_URL, weight, True, None)
        seen[(NOTE_EXT_URL, weight)] = (NOTE_EXT_URL, weight, True, NOTE_EXT_RANGE)
    seen[(APP_URL, 400)] = (APP_URL, 400, True, None)
    return seen.values()


def out_name(url, weight, variable):
    """fustat-latin-wght-normal at 400: fustat-400-normal; comic-neue-latin-700-italic:
    comic-neue-700-italic; noto-sans-greek-wght-italic at 300: noto-sans-greek-300-italic;
    noto-sans-latin-ext-wght-normal at 300: noto-sans-latin-ext-300-normal."""
    stem = re.sub(r"-latin-(?!ext-)", "-", Path(url).stem)
    if variable:
        stem = stem.replace("-wght-", f"-{weight}-")
    return f"{stem}.ttf"


def keep_only(font, points):
    """`font` cut to the characters `points` names, its layout kept."""
    options = subset.Options()
    options.layout_features = ["*"]
    options.name_IDs = ["*"]
    options.notdef_outline = True
    cutter = subset.Subsetter(options)
    cutter.populate(unicodes=points)
    cutter.subset(font)


def board():
    OUT.mkdir(exist_ok=True)
    BOARD_FONTS.mkdir(parents=True, exist_ok=True)
    licences = {GSF_PACKAGE}
    for source, target in GSF_SOURCES:
        font = TTFont(ROOT / "node_modules" / source, recalcTimestamp=False)
        font = instancer.instantiateVariableFont(font, GSF_AXES)
        font.flavor = "woff2"
        font.save(target)
        print(f"{target.relative_to(ROOT)} <- {source} at ROND 40, wght 300..800")
    for url, weight, variable, points in sorted(faces(), key=lambda face: face[:3]):
        if url.startswith("./"):
            source_path = CSS.parent / url
        else:
            licences.add(url.split("/files/")[0])
            source_path = ROOT / "node_modules" / url
        # The source's own timestamp, so a second run writes the same bytes.
        font = TTFont(source_path, recalcTimestamp=False)
        font.flavor = None
        if variable:
            font = instancer.instantiateVariableFont(font, {"wght": weight})
        if points:
            keep_only(font, unicode_range(points))
        name = out_name(url, weight, variable)
        font.save(OUT / name)
        print(f"{name} <- {url}" + (f" at wght {weight}" if variable else ""))
    for package in sorted(licences):
        target = OUT / "LICENSES" / f"OFL-{package.split('/')[1]}.txt"
        target.parent.mkdir(exist_ok=True)
        shutil.copyfile(ROOT / "node_modules" / package / "LICENSE", target)


# The server's faces -----------------------------------------------------------

GOOGLE_FONTS = "https://raw.githubusercontent.com/google/fonts/1179807583d55291a13604e30b6affd988d08bb4/ofl"
NOTO_EMOJI = "https://raw.githubusercontent.com/googlefonts/noto-emoji/99701e07d3d1fe1bdbcdb14964547f0fd592966f/2D/fonts"
OFL_SHA = "1c05c68c34f9708415aada51f17e1b0092d2cea709bf4a94cd38114f9e73d7d9"

# In the order the renderer looks a character up in them (fonts.rs SERVER).
CJK = (
    (
        "noto-sans-tc",
        f"{GOOGLE_FONTS}/notosanstc/NotoSansTC%5Bwght%5D.ttf",
        "864727d210d54f2537bbe23b3a839436c3992af72de9322af5270897246bd44f",
    ),
    (
        "noto-sans-sc",
        f"{GOOGLE_FONTS}/notosanssc/NotoSansSC%5Bwght%5D.ttf",
        "a3041811a78c361b1de50f953c805e0244951c21c5bd412f7232ef0d899af0da",
    ),
    (
        "noto-sans-jp",
        f"{GOOGLE_FONTS}/notosansjp/NotoSansJP%5Bwght%5D.ttf",
        "c2f3b4d463500a2ddcd3849cded1fceeb9fd6d1c32e6cbecd568453ba50fc68f",
    ),
    (
        "noto-sans-kr",
        f"{GOOGLE_FONTS}/notosanskr/NotoSansKR%5Bwght%5D.ttf",
        "194018e6b2b293a7964f037b25c0249ce1418bc9ab3c971060a03aa57861e252",
    ),
)
CJK_WEIGHTS = (400, 600)
EMOJI = (
    "noto-color-emoji",
    f"{NOTO_EMOJI}/Noto-COLRv1.ttf",
    "b8e25ea68db82f9e4d0aee921f4420be2be39887bd5c893a2ad98710531f9d0c",
)
LICENCES = (
    ("OFL-noto-sans-cjk.txt", f"{GOOGLE_FONTS}/notosanstc/OFL.txt", OFL_SHA),
    (
        "OFL-noto-color-emoji.txt",
        f"{NOTO_EMOJI}/LICENSE",
        "6a73f9541c2de74158c0e7cf6b0a58ef774f5a780bf191f2d7ec9cc53efe2bf2",
    ),
)


def fetched(url, sha):
    with urllib.request.urlopen(url, timeout=120) as response:
        data = response.read()
    found = hashlib.sha256(data).hexdigest()
    if found != sha:
        sys.exit(f"{url}: SHA-256 {found}, expected {sha}")
    return data


def server(target):
    target.mkdir(parents=True, exist_ok=True)
    stamp = json.dumps(
        {
            "fonttools": fontTools.version,
            "sources": [sha for *_, sha in (*CJK, EMOJI, *LICENCES)],
            "weights": CJK_WEIGHTS,
        }
    )
    if (target / "SOURCES.json").exists() and (
        target / "SOURCES.json"
    ).read_text() == stamp:
        print(f"{target}: up to date")
        return
    covered = set()
    for name, url, sha in CJK:
        source = target / f"{name}.source.ttf"
        source.write_bytes(fetched(url, sha))
        own = set(TTFont(source).getBestCmap())
        keep = own - covered
        covered |= own
        for weight in CJK_WEIGHTS:
            font = instancer.instantiateVariableFont(
                TTFont(source, recalcTimestamp=False), {"wght": weight}
            )
            keep_only(font, keep)
            font.save(target / f"{name}-{weight}.ttf")
            print(f"{name}-{weight}.ttf: {len(keep)} characters")
        source.unlink()
    name, url, sha = EMOJI
    (target / f"{name}.ttf").write_bytes(fetched(url, sha))
    print(f"{name}.ttf")
    for name, url, sha in LICENCES:
        (target / name).write_bytes(fetched(url, sha))
    (target / "SOURCES.json").write_text(stamp)


# What a board may hold ----------------------------------------------------------

TS_TABLE = ROOT / "src/features/blocksuite/boardCharacters.generated.ts"
RUST_TABLE = CRATE / "src/characters.rs"
GENERATED = (
    "Generated by collaboration-rs/crates/picture/scripts/fonts.py from the board's "
    "and the server's faces. Do not edit manually."
)

# The faces a character falls back to in every text (fonts.rs NOTO and SERVER);
# every other face in fonts/ but KaTeX's, the notes' Latin Extended and the app
# formula host's Fustat 400 is one a text starts in. Those (fonts.rs
# GSF_SOFT_VARIABLE_EXT) come right after a note's face, before the Noto faces,
# and add nothing here: every board face lacks what they hold but the Noto
# Latin Extended face has it.
FALLBACK = (
    "noto-sans-greek-",
    "noto-sans-cyrillic-",
    "noto-sans-math-",
    "noto-sans-latin-ext-",
)
SKIPPED = ("KaTeX_", "gsf-soft-latin-ext-", "fustat-")

# Right-to-left text, and scripts that need complex layout, are refused even
# where a face has them (Epo 2026-12-10): bidi classes, then the Indic scripts
# (Devanagari to Sinhala, Devanagari Extended, Vedic Extensions) and Thai.
REFUSED_BIDI = {
    "R",
    "AL",
    "RLE",
    "LRE",
    "RLO",
    "LRO",
    "PDF",
    "RLI",
    "LRI",
    "FSI",
    "PDI",
}
REFUSED_BLOCKS = (
    (0x0900, 0x0DFF),
    (0x0E00, 0x0E7F),
    (0xA8E0, 0xA8FF),
    (0x1CD0, 0x1CFF),
)

# Text's own controls, which no face maps: tab and the line breaks.
CONTROLS = {0x09, 0x0A, 0x0D}
# Unicode's default ignorable code points, which shaping hides (text.rs).
IGNORABLE = (
    (0x00AD, 0x00AD),
    (0x034F, 0x034F),
    (0x061C, 0x061C),
    (0x115F, 0x1160),
    (0x17B4, 0x17B5),
    (0x180B, 0x180F),
    (0x200B, 0x200F),
    (0x202A, 0x202E),
    (0x2060, 0x206F),
    (0x3164, 0x3164),
    (0xFE00, 0xFE0F),
    (0xFEFF, 0xFEFF),
    (0xFFA0, 0xFFA0),
    (0x1BCA0, 0x1BCA3),
    (0x1D173, 0x1D17A),
    (0xE0000, 0xE0FFF),
)


def refused(point):
    char = chr(point)
    if unicodedata.bidirectional(char) in REFUSED_BIDI:
        return True
    # A private use character is a face's own (Noto Color Emoji's), which no
    # browser face draws.
    if unicodedata.category(char) == "Co":
        return True
    return any(first <= point <= last for first, last in REFUSED_BLOCKS)


def ranges(points):
    """Sorted code points as [first, last] runs."""
    runs = []
    for point in sorted(points):
        if runs and runs[-1][1] == point - 1:
            runs[-1][1] = point
        else:
            runs.append([point, point])
    return runs


def drawable(server_dir):
    starts, falls = [], set()
    # A fallback set holds what all its files hold: a text in any style and
    # weight falls back to one of them (Noto Sans Latin Extended's italic
    # lacks the som sign, U+20C0).
    sets = {prefix: [] for prefix in FALLBACK}
    for path in sorted(OUT.glob("*.ttf")):
        if path.name.startswith(SKIPPED):
            continue
        cmap = set(TTFont(path).getBestCmap())
        if path.name.startswith(FALLBACK):
            sets[next(p for p in FALLBACK if path.name.startswith(p))].append(cmap)
        else:
            starts.append(cmap)
    for cmaps in sets.values():
        falls |= set.intersection(*cmaps)
    server_faces = sorted(server_dir.glob("*.ttf"))
    if not server_faces:
        sys.exit(
            f"{server_dir} holds no faces: run `fonts.py server {server_dir}` first"
        )
    for path in server_faces:
        falls |= set(TTFont(path).getBestCmap())
    every = set.intersection(*starts) | falls | CONTROLS
    for first, last in IGNORABLE:
        every.update(range(first, last + 1))
    return [point for point in every if not refused(point)]


def table(server_dir):
    runs = ranges(drawable(server_dir))
    rows = [runs[at : at + 6] for at in range(0, len(runs), 6)]
    lines = [
        ", ".join(f"0x{first:X}, 0x{last:X}" for first, last in row) for row in rows
    ]
    TS_TABLE.write_text(
        f"// {GENERATED}\n"
        "/** What a canvas may hold (plan §5a): the code points every face a text\n"
        " * starts in draws, or a face every text falls back to draws, less\n"
        " * right-to-left and complex scripts; tab, the line breaks and the\n"
        " * invisible characters shaping hides. The first and last code point of\n"
        " * each run, sorted. */\n"
        "export const DRAWABLE: readonly number[] = [\n"
        + "\n".join(f"  {line}," for line in lines)
        + "\n];\n"
    )
    RUST_TABLE.write_text(
        f"//! {GENERATED}\n"
        "//! What a board may hold (plan §5a): the code points every face a text\n"
        "//! starts in draws, or a face every text falls back to draws, less\n"
        "//! right-to-left and complex scripts; tab, the line breaks and the\n"
        "//! invisible characters shaping hides.\n"
        "\n"
        "/// The first and last code point of each run, sorted.\n"
        "#[rustfmt::skip]\n"
        "pub const DRAWABLE: &[u32] = &[\n"
        + "\n".join(f"    {line}," for line in lines)
        + "\n];\n"
    )
    print(
        f"{len(runs)} runs, {sum(last - first + 1 for first, last in runs)} characters"
    )


def main():
    match sys.argv[1:]:
        case ["board"]:
            board()
        case ["server", target]:
            server(Path(target))
        case ["table", server_dir]:
            table(Path(server_dir))
        case _:
            sys.exit(__doc__)


if __name__ == "__main__":
    main()
