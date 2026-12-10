//! The server's faces (plan §4) and how a canvas font picks one.
//!
//! The board's faces are TrueType files converted from the exact woff2 files
//! the browser loads (`scripts/fonts.py`, from `drawingBoard.css`), a variable
//! face pinned at the weight its @font-face declares, so BetterOffice's
//! `FontStore` (which reads a variable font's default instance only) draws
//! the browser's outlines and advances. A family picks its face as CSS does
//! (style, then the weight order of CSS Fonts 4 §5.2); a family without
//! italics gets Chrome's synthetic oblique. Liberation Sans, Serif and Mono
//! (`scripts/liberation.mjs`) stand in for Arial, Times New Roman and the
//! notes' code stack in later kinds.
//!
//! Later steps add the faces a board's own fonts lack, after the board face
//! in [Fonts::chain]: Noto Sans for Greek, Cyrillic and symbols, the CJK
//! faces, Noto Color Emoji; KaTeX's faces stand apart, by explicit family.

use ooxml_text::{FontId, FontStore};

use crate::Refusal;

macro_rules! faces {
    ($($file:literal),* $(,)?) => {
        &[$(($file, include_bytes!(concat!("../fonts/", $file)))),*]
    };
}

/// Every embedded face by file name.
const FILES: &[(&str, &[u8])] = faces![
    "fustat-300-normal.ttf",
    "fustat-400-normal.ttf",
    "fustat-500-normal.ttf",
    "fustat-600-normal.ttf",
    "fustat-700-normal.ttf",
    "fustat-800-normal.ttf",
    "comic-neue-300-normal.ttf",
    "comic-neue-300-italic.ttf",
    "comic-neue-400-normal.ttf",
    "comic-neue-400-italic.ttf",
    "comic-neue-700-normal.ttf",
    "comic-neue-700-italic.ttf",
    "lora-400-normal.ttf",
    "lora-400-italic.ttf",
    "lora-600-normal.ttf",
    "lora-600-italic.ttf",
    "jetbrains-mono-300-normal.ttf",
    "jetbrains-mono-300-italic.ttf",
    "jetbrains-mono-400-normal.ttf",
    "jetbrains-mono-400-italic.ttf",
    "jetbrains-mono-600-normal.ttf",
    "jetbrains-mono-600-italic.ttf",
    "LiberationSans-Regular.ttf",
    "LiberationSans-Bold.ttf",
    "LiberationSans-Italic.ttf",
    "LiberationSans-BoldItalic.ttf",
    "LiberationSerif-Regular.ttf",
    "LiberationSerif-Bold.ttf",
    "LiberationSerif-Italic.ttf",
    "LiberationSerif-BoldItalic.ttf",
    "LiberationMono-Regular.ttf",
    "LiberationMono-Bold.ttf",
    "LiberationMono-Italic.ttf",
    "LiberationMono-BoldItalic.ttf",
];

/// One @font-face: italic or not, its declared weight, its file.
type Declared = (bool, u16, &'static str);

const FUSTAT: &[Declared] = &[
    (false, 300, "fustat-300-normal.ttf"),
    (false, 400, "fustat-400-normal.ttf"),
    (false, 600, "fustat-600-normal.ttf"),
];
/// Comic Neue has no 600: its 700 is declared at 600.
const COMIC_NEUE: &[Declared] = &[
    (false, 300, "comic-neue-300-normal.ttf"),
    (true, 300, "comic-neue-300-italic.ttf"),
    (false, 400, "comic-neue-400-normal.ttf"),
    (true, 400, "comic-neue-400-italic.ttf"),
    (false, 600, "comic-neue-700-normal.ttf"),
    (true, 600, "comic-neue-700-italic.ttf"),
];
const LORA: &[Declared] = &[
    (false, 400, "lora-400-normal.ttf"),
    (true, 400, "lora-400-italic.ttf"),
    (false, 600, "lora-600-normal.ttf"),
    (true, 600, "lora-600-italic.ttf"),
];
const JETBRAINS_MONO: &[Declared] = &[
    (false, 300, "jetbrains-mono-300-normal.ttf"),
    (true, 300, "jetbrains-mono-300-italic.ttf"),
    (false, 400, "jetbrains-mono-400-normal.ttf"),
    (true, 400, "jetbrains-mono-400-italic.ttf"),
    (false, 600, "jetbrains-mono-600-normal.ttf"),
    (true, 600, "jetbrains-mono-600-italic.ttf"),
];

/// The board's font families (`FontFamily`) and their faces, as
/// `drawingBoard.css` declares them.
const FAMILIES: &[(&str, &[Declared])] = &[
    ("blocksuite:surface:Inter", FUSTAT),
    ("blocksuite:surface:Poppins", FUSTAT),
    ("blocksuite:surface:Satoshi", FUSTAT),
    ("blocksuite:surface:BebasNeue", FUSTAT),
    ("blocksuite:surface:OrelegaOne", FUSTAT),
    ("blocksuite:surface:ComicNeue", COMIC_NEUE),
    ("blocksuite:surface:Kalam", COMIC_NEUE),
    ("blocksuite:surface:Lora", LORA),
    ("blocksuite:surface:JetBrainsMono", JETBRAINS_MONO),
];

const LIBERATION_SANS: &[Declared] = &[
    (false, 400, "LiberationSans-Regular.ttf"),
    (true, 400, "LiberationSans-Italic.ttf"),
    (false, 700, "LiberationSans-Bold.ttf"),
    (true, 700, "LiberationSans-BoldItalic.ttf"),
];
const LIBERATION_SERIF: &[Declared] = &[
    (false, 400, "LiberationSerif-Regular.ttf"),
    (true, 400, "LiberationSerif-Italic.ttf"),
    (false, 700, "LiberationSerif-Bold.ttf"),
    (true, 700, "LiberationSerif-BoldItalic.ttf"),
];

/// The system families the cards' canvas fonts name (`12px Arial,
/// sans-serif` on planes, charts and shape marks), as their
/// metric-compatible Liberation faces (plan §3a).
const SYSTEM: &[(&str, &[Declared])] = &[
    ("Arial", LIBERATION_SANS),
    ("Times New Roman", LIBERATION_SERIF),
];

/// A note's faces (`kinds::note`): the app's "Fustat Variable" (its range
/// is 200 to 800) pinned at the weights a note's text takes, and Liberation
/// Mono, the open face in inline code's stack (plan §4).
const FUSTAT_VARIABLE: &[Declared] = &[
    (false, 500, "fustat-500-normal.ttf"),
    (false, 600, "fustat-600-normal.ttf"),
    (false, 700, "fustat-700-normal.ttf"),
    (false, 800, "fustat-800-normal.ttf"),
];
const LIBERATION_MONO: &[Declared] = &[
    (false, 400, "LiberationMono-Regular.ttf"),
    (true, 400, "LiberationMono-Italic.ttf"),
    (false, 700, "LiberationMono-Bold.ttf"),
    (true, 700, "LiberationMono-BoldItalic.ttf"),
];
const NOTES: &[(&str, &[Declared])] = &[
    ("Fustat Variable", FUSTAT_VARIABLE),
    ("Liberation Mono", LIBERATION_MONO),
];

/// Chrome's synthetic oblique (`SkFont::setSkewX(-1/4)`).
const SYNTHETIC_SKEW: f32 = -0.25;

/// A face as a canvas font picked it.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Face {
    pub id: FontId,
    /// The x skew per unit of y (y down) Chrome adds for an italic the
    /// family lacks; 0 otherwise.
    pub skew: f32,
}

/// A face's vertical metrics at a size, rounded as Chrome rounds them
/// (`FontMetrics::AscentDescentWithHacks`, `SimpleFontData`).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Vertical {
    pub ascent: f64,
    pub descent: f64,
    pub line_gap: f64,
}

/// The server's faces in one store, loaded once. Not `Sync`: the store
/// caches shapes in cells, so share it behind a lock or keep one per thread.
pub struct Fonts {
    store: FontStore,
    ids: Vec<(&'static str, FontId)>,
}

impl Fonts {
    /// Registers every embedded face.
    pub fn load() -> Result<Fonts, Refusal> {
        let mut store = FontStore::new();
        let mut ids = Vec::with_capacity(FILES.len() + KATEX_FILES.len());
        for (file, bytes) in FILES.iter().chain(KATEX_FILES) {
            let id = store
                .register_slice(bytes)
                .map_err(|error| Refusal::Fonts(format!("{file}: {error}")))?;
            ids.push((*file, id));
        }
        Ok(Fonts { store, ids })
    }

    pub fn store(&self) -> &FontStore {
        &self.store
    }

    fn file(&self, file: &str) -> Result<FontId, Refusal> {
        self.ids
            .iter()
            .find(|(name, _)| *name == file)
            .map(|(_, id)| *id)
            .ok_or_else(|| Refusal::Fonts(format!("{file} is not embedded")))
    }

    /// The face a canvas font `style weight family` draws with (`family` as
    /// BlockSuite stores it, `blocksuite:surface:Inter`, or a [SYSTEM]
    /// family).
    pub fn face(&self, family: &str, weight: u16, italic: bool) -> Result<Face, Refusal> {
        let declared = FAMILIES
            .iter()
            .chain(SYSTEM)
            .chain(NOTES)
            .find(|(name, _)| *name == family)
            .map(|(_, declared)| *declared)
            .ok_or_else(|| Refusal::Font(family.to_owned()))?;
        let (file, synthetic) =
            select(declared, weight, italic).ok_or_else(|| Refusal::Font(family.to_owned()))?;
        Ok(Face {
            id: self.file(file)?,
            skew: if synthetic { SYNTHETIC_SKEW } else { 0.0 },
        })
    }

    /// The faces a character is looked for in, in order. Only the board face
    /// so far; later steps add the coverage faces after it.
    pub fn chain(&self, face: Face) -> [Face; 1] {
        [face]
    }

    pub fn vertical(&self, face: Face, size: f64) -> Result<Vertical, Refusal> {
        self.vertical_at(face, size, 1.0)
    }

    /// The same metrics as the page lays them out at a device scale: Chrome
    /// rounds them in device pixels, so at 2 a half pixel is kept (a note's
    /// DOM, `kinds::note`).
    pub fn vertical_at(&self, face: Face, size: f64, device: f64) -> Result<Vertical, Refusal> {
        let metrics = self
            .store
            .metrics(face.id)
            .map_err(|error| Refusal::Fonts(error.to_string()))?;
        // Skia (FreeType) reads the typo metrics under USE_TYPO_METRICS, else
        // hhea, in f32 at the text size; Chrome rounds each half to a pixel.
        let (ascent, descent, gap) = if metrics.os2_fs_selection & (1 << 7) != 0 {
            (
                metrics.os2_typo_ascender,
                metrics.os2_typo_descender,
                metrics.os2_typo_line_gap,
            )
        } else {
            (
                metrics.hhea_ascender,
                metrics.hhea_descender,
                metrics.hhea_line_gap,
            )
        };
        let upem = f32::from(metrics.units_per_em);
        let scaled = |units: i16| f32::from(units) / upem * (size * device) as f32;
        let round = |value: f32| f64::from((value + 0.5).floor()) / device;
        Ok(Vertical {
            ascent: round(scaled(ascent)),
            descent: round(-scaled(descent)),
            line_gap: round(scaled(gap)),
        })
    }
}

/// CSS font matching over one family's faces: italic faces for italic (else
/// normal ones, slanted), normal for normal (else italic), then the nearest
/// weight in CSS Fonts 4's order. The file and whether it is slanted.
fn select(declared: &[Declared], weight: u16, italic: bool) -> Option<(&'static str, bool)> {
    let styled: Vec<&Declared> = declared.iter().filter(|face| face.0 == italic).collect();
    let (faces, synthetic) = if styled.is_empty() {
        (declared.iter().collect::<Vec<_>>(), italic)
    } else {
        (styled, false)
    };
    let w = i32::from(weight);
    // Lower sorts first: exact, then the order §5.2 walks for this weight.
    let order = |face: &&Declared| -> (u8, i32) {
        let f = i32::from(face.1);
        if f == w {
            return (0, 0);
        }
        if (400..=500).contains(&w) {
            if f > w && f <= 500 {
                (1, f - w)
            } else if f < w {
                (2, w - f)
            } else {
                (3, f - w)
            }
        } else if w < 400 {
            if f < w { (1, w - f) } else { (2, f - w) }
        } else if f > w {
            (1, f - w)
        } else {
            (2, w - f)
        }
    };
    faces
        .into_iter()
        .min_by_key(order)
        .map(|face| (face.2, synthetic))
}

// KaTeX's faces (`kinds::formula`) -------------------------------------------

/// KaTeX 0.19.1's 20 faces (`katex/dist/fonts`), the TTFs beside the woff2
/// files the page loads.
const KATEX_FILES: &[(&str, &[u8])] = faces![
    "KaTeX_AMS-Regular.ttf",
    "KaTeX_Caligraphic-Bold.ttf",
    "KaTeX_Caligraphic-Regular.ttf",
    "KaTeX_Fraktur-Bold.ttf",
    "KaTeX_Fraktur-Regular.ttf",
    "KaTeX_Main-Bold.ttf",
    "KaTeX_Main-BoldItalic.ttf",
    "KaTeX_Main-Italic.ttf",
    "KaTeX_Main-Regular.ttf",
    "KaTeX_Math-BoldItalic.ttf",
    "KaTeX_Math-Italic.ttf",
    "KaTeX_SansSerif-Bold.ttf",
    "KaTeX_SansSerif-Italic.ttf",
    "KaTeX_SansSerif-Regular.ttf",
    "KaTeX_Script-Regular.ttf",
    "KaTeX_Size1-Regular.ttf",
    "KaTeX_Size2-Regular.ttf",
    "KaTeX_Size3-Regular.ttf",
    "KaTeX_Size4-Regular.ttf",
    "KaTeX_Typewriter-Regular.ttf",
];

/// KaTeX's families as `katex.css` declares their faces. Every file says
/// regular and upright in its own tables, so a face is found by this
/// declaration only, never by what the file claims.
const KATEX: &[(&str, &[Declared])] = &[
    ("KaTeX_AMS", &[(false, 400, "KaTeX_AMS-Regular.ttf")]),
    (
        "KaTeX_Caligraphic",
        &[
            (false, 700, "KaTeX_Caligraphic-Bold.ttf"),
            (false, 400, "KaTeX_Caligraphic-Regular.ttf"),
        ],
    ),
    (
        "KaTeX_Fraktur",
        &[
            (false, 700, "KaTeX_Fraktur-Bold.ttf"),
            (false, 400, "KaTeX_Fraktur-Regular.ttf"),
        ],
    ),
    (
        "KaTeX_Main",
        &[
            (false, 700, "KaTeX_Main-Bold.ttf"),
            (true, 700, "KaTeX_Main-BoldItalic.ttf"),
            (true, 400, "KaTeX_Main-Italic.ttf"),
            (false, 400, "KaTeX_Main-Regular.ttf"),
        ],
    ),
    (
        "KaTeX_Math",
        &[
            (true, 700, "KaTeX_Math-BoldItalic.ttf"),
            (true, 400, "KaTeX_Math-Italic.ttf"),
        ],
    ),
    (
        "KaTeX_SansSerif",
        &[
            (false, 700, "KaTeX_SansSerif-Bold.ttf"),
            (true, 400, "KaTeX_SansSerif-Italic.ttf"),
            (false, 400, "KaTeX_SansSerif-Regular.ttf"),
        ],
    ),
    ("KaTeX_Script", &[(false, 400, "KaTeX_Script-Regular.ttf")]),
    ("KaTeX_Size1", &[(false, 400, "KaTeX_Size1-Regular.ttf")]),
    ("KaTeX_Size2", &[(false, 400, "KaTeX_Size2-Regular.ttf")]),
    ("KaTeX_Size3", &[(false, 400, "KaTeX_Size3-Regular.ttf")]),
    ("KaTeX_Size4", &[(false, 400, "KaTeX_Size4-Regular.ttf")]),
    (
        "KaTeX_Typewriter",
        &[(false, 400, "KaTeX_Typewriter-Regular.ttf")],
    ),
];

/// Chrome emboldens a face lighter than this when the text asks for this
/// or heavier (`FontDescription::SyntheticBold`).
const BOLD_THRESHOLD: u16 = 600;

impl Fonts {
    /// The face a KaTeX family draws with at a weight and style, matched as
    /// CSS matches `katex.css`'s faces: an italic the family lacks is
    /// Chrome's synthetic oblique; a bold it lacks, which Chrome emboldens,
    /// is refused.
    pub fn katex(&self, family: &str, weight: u16, italic: bool) -> Result<Face, Refusal> {
        let declared = KATEX
            .iter()
            .find(|(name, _)| *name == family)
            .map(|(_, declared)| *declared)
            .ok_or_else(|| Refusal::Font(family.to_owned()))?;
        let (file, synthetic) =
            select(declared, weight, italic).ok_or_else(|| Refusal::Font(family.to_owned()))?;
        let own = declared
            .iter()
            .find(|face| face.2 == file)
            .map_or(0, |face| face.1);
        if weight >= BOLD_THRESHOLD && own < BOLD_THRESHOLD {
            return Err(Refusal::Unsupported(format!("bold {family}")));
        }
        Ok(Face {
            id: self.file(file)?,
            skew: if synthetic { SYNTHETIC_SKEW } else { 0.0 },
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn katex_faces_go_by_their_declarations() {
        let fonts = Fonts::load().unwrap();
        let file = |family, weight, italic| {
            let face = fonts.katex(family, weight, italic).unwrap();
            let name = fonts.ids.iter().find(|(_, id)| *id == face.id).unwrap().0;
            (name, face.skew)
        };
        // The files all say regular: "sin" stays upright, x italic.
        assert_eq!(
            file("KaTeX_Main", 400, false),
            ("KaTeX_Main-Regular.ttf", 0.0)
        );
        assert_eq!(
            file("KaTeX_Math", 400, true),
            ("KaTeX_Math-Italic.ttf", 0.0)
        );
        assert_eq!(
            file("KaTeX_Main", 700, true),
            ("KaTeX_Main-BoldItalic.ttf", 0.0)
        );
        // Upright KaTeX_Math has italic faces only; an italic AMS is slanted.
        assert_eq!(
            file("KaTeX_Math", 400, false),
            ("KaTeX_Math-Italic.ttf", 0.0)
        );
        assert_eq!(
            file("KaTeX_AMS", 400, true),
            ("KaTeX_AMS-Regular.ttf", SYNTHETIC_SKEW)
        );
        assert_eq!(
            fonts.katex("KaTeX_AMS", 700, false),
            Err(Refusal::Unsupported("bold KaTeX_AMS".into()))
        );
    }

    #[test]
    fn weights_fall_as_css_matches_them() {
        assert_eq!(
            select(FUSTAT, 500, false),
            Some(("fustat-400-normal.ttf", false))
        );
        assert_eq!(
            select(FUSTAT, 700, false),
            Some(("fustat-600-normal.ttf", false))
        );
        assert_eq!(
            select(FUSTAT, 300, true),
            Some(("fustat-300-normal.ttf", true))
        );
        assert_eq!(
            select(COMIC_NEUE, 700, true),
            Some(("comic-neue-700-italic.ttf", false))
        );
        assert_eq!(
            select(LORA, 300, false),
            Some(("lora-400-normal.ttf", false))
        );
        assert_eq!(
            select(LORA, 500, true),
            Some(("lora-400-italic.ttf", false))
        );
    }

    #[test]
    fn every_face_loads_and_fustat_rounds_as_chrome() {
        let fonts = Fonts::load().unwrap();
        let face = fonts.face("blocksuite:surface:Inter", 400, false).unwrap();
        // Fustat: ascent 1000, descent 420 per 1000; 6.72 rounds to 7.
        let vertical = fonts.vertical(face, 16.0).unwrap();
        assert_eq!(
            (vertical.ascent, vertical.descent, vertical.line_gap),
            (16.0, 7.0, 0.0)
        );
        assert_eq!(
            fonts.face("Comic Sans", 400, false),
            Err(Refusal::Font("Comic Sans".into()))
        );
    }

    /// The faces here are the ones `drawingBoard.css` declares, named as
    /// `scripts/fonts.py` names their converted files.
    #[test]
    fn faces_match_the_board_css() {
        let css = std::fs::read_to_string(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../src/features/blocksuite/drawingBoard.css"
        ))
        .unwrap();
        let mut declared = Vec::new();
        for block in css.split("@font-face").skip(1) {
            let field = |name: &str| {
                let start = block.find(&format!("{name}:")).unwrap() + name.len() + 1;
                block[start..].split(';').next().unwrap().trim().to_owned()
            };
            let family = field("font-family").trim_matches('"').to_owned();
            let italic = field("font-style") == "italic";
            let weight: u16 = field("font-weight").parse().unwrap();
            let url = field("src");
            let url = url.split('"').nth(1).unwrap();
            let stem = url.rsplit('/').next().unwrap().trim_end_matches(".woff2");
            let (name, rest) = stem.split_once("-latin-").unwrap();
            let file = if url.contains("-wght-") {
                let style = if italic { "italic" } else { "normal" };
                format!("{name}-{weight}-{style}.ttf")
            } else {
                format!("{name}-{rest}.ttf")
            };
            declared.push((family, italic, weight, file));
        }
        let mut ours: Vec<_> = FAMILIES
            .iter()
            .flat_map(|(family, faces)| {
                faces.iter().map(|(italic, weight, file)| {
                    ((*family).to_owned(), *italic, *weight, (*file).to_owned())
                })
            })
            .collect();
        declared.sort();
        ours.sort();
        assert_eq!(declared, ours);
    }
}
