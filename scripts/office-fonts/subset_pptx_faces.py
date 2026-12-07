"""The slide viewer's Latin faces: Liberation Sans cut to Latin, Greek and
common symbols (about half the bytes), with the codepoints the full faces
add, which make a deck load the full faces instead (src/office-runtime/pptxFonts.ts).

Liberation's licence (OFL-Liberation.txt beside the faces) reserves its font
names, so the cut faces are renamed Capy Sans Latin; the frame registers them
as Arial either way.

    uv run --no-project --with fonttools python scripts/office-fonts/subset_pptx_faces.py
"""

import json
from pathlib import Path

from fontTools import subset
from fontTools.ttLib import TTFont

ROOT = Path(__file__).resolve().parents[2]
SOURCE = ROOT / "vendor/betteroffice/packages/fonts/assets"
OUT = ROOT / "src/office-runtime/fonts"
STYLES = ["Regular", "Bold", "Italic", "BoldItalic"]
STYLE_NAMES = {
    "Regular": "Regular",
    "Bold": "Bold",
    "Italic": "Italic",
    "BoldItalic": "Bold Italic",
}
FAMILY = "Capy Sans Latin"

# Latin with its extensions and combining marks, Greek, and the punctuation,
# currency, arrows, maths, box and shape symbols slides use. Not IPA,
# Cyrillic, Hebrew or polytonic Greek.
RANGES = [
    (0x0000, 0x024F),
    (0x02B0, 0x02FF),
    (0x0300, 0x036F),
    (0x0370, 0x03FF),
    (0x1E00, 0x1EFF),
    (0x2000, 0x23FF),
    (0x2500, 0x26FF),
    (0xFB00, 0xFB06),
    (0xFFFC, 0xFFFD),
]


def ranges_of(codepoints):
    out = []
    for cp in sorted(codepoints):
        if out and out[-1][1] == cp - 1:
            out[-1][1] = cp
        else:
            out.append([cp, cp])
    return out


def main():
    wanted = {cp for start, end in RANGES for cp in range(start, end + 1)}
    extras = set()
    for style in STYLES:
        font = TTFont(SOURCE / f"LiberationSans-{style}.ttf")
        version = font["name"].getDebugName(5).removeprefix("Version ")
        extras |= set(font.getBestCmap()) - wanted
        options = subset.Options()
        options.layout_features = ["*"]
        # The full faces' old kern table too, so text shapes as it did.
        options.legacy_kern = True
        options.name_IDs = ["*"]
        options.notdef_outline = True
        subsetter = subset.Subsetter(options)
        subsetter.populate(unicodes=wanted)
        subsetter.subset(font)
        name = font["name"]
        style_name = STYLE_NAMES[style]
        postscript = f"{FAMILY.replace(' ', '')}-{style}"
        name.removeNames(nameID=7)
        name.setName(FAMILY, 1, 3, 1, 0x409)
        name.setName(f"{FAMILY} {style_name} {version}", 3, 3, 1, 0x409)
        name.setName(f"{FAMILY} {style_name}", 4, 3, 1, 0x409)
        name.setName(postscript, 6, 3, 1, 0x409)
        name.setName(
            f"Latin and Greek subset of Liberation Sans {version}, renamed as its Reserved Font Name requires.",
            10,
            3,
            1,
            0x409,
        )
        # Mac-platform records would still say Liberation.
        name.names = [record for record in name.names if record.platformID == 3]
        font.save(OUT / f"{postscript}.ttf")
    (OUT / "latinExtras.json").write_text(json.dumps(ranges_of(extras)) + "\n")


main()
