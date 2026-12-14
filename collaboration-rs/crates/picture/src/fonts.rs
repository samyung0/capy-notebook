//! The server's faces (plan §4) and how a canvas font picks one.
//!
//! The board's faces are TrueType files converted from the exact woff2 files
//! the browser loads (`scripts/fonts.py board`, from `drawingBoard.css`), a
//! variable face pinned at the weight its @font-face declares, so
//! BetterOffice's `FontStore` (which reads a variable font's default instance
//! only) draws the browser's outlines and advances. A family picks its face as
//! CSS does (style, then the weight order of CSS Fonts 4 §5.2); a family
//! without italics gets Chrome's synthetic oblique. Liberation Sans, Serif and
//! Mono (`scripts/liberation.mjs`) stand in for Arial, Times New Roman and the
//! notes' code stack.
//!
//! A character a text's face lacks is looked for along its [chain]: Noto
//! Sans's Greek, Cyrillic and Latin Extended and Noto Sans Math, which the
//! board's CSS declares beside each board face (embedded, as the browser's
//! files), then
//! the server's own faces, Noto Sans TC, SC, JP and KR and Noto Color Emoji,
//! which live in the collab image only (`scripts/fonts.py server`) and are
//! read from their folder the first time a character needs one. What a
//! board may hold at all is [crate::characters]'s table, generated from these
//! same files.

use std::cell::OnceCell;
use std::path::{Path, PathBuf};

use ooxml_text::{
    FontId, FontMetrics, FontStore, GlyphOutline, ShapeDirection, ShapeFeature, ShapedGlyph,
    shape_with_direction,
};

use crate::Refusal;

macro_rules! faces {
    ($($file:literal),* $(,)?) => {
        &[$(($file, include_bytes!(concat!("../fonts/", $file)))),*]
    };
}

/// Every embedded face by file name.
const FILES: &[(&str, &[u8])] = faces![
    "gsf-soft-300-normal.ttf",
    "gsf-soft-400-normal.ttf",
    "gsf-soft-500-normal.ttf",
    "gsf-soft-600-normal.ttf",
    "gsf-soft-700-normal.ttf",
    "gsf-soft-800-normal.ttf",
    "fustat-400-normal.ttf",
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
    "noto-sans-greek-300-normal.ttf",
    "noto-sans-greek-300-italic.ttf",
    "noto-sans-greek-400-normal.ttf",
    "noto-sans-greek-400-italic.ttf",
    "noto-sans-greek-600-normal.ttf",
    "noto-sans-greek-600-italic.ttf",
    "noto-sans-cyrillic-300-normal.ttf",
    "noto-sans-cyrillic-300-italic.ttf",
    "noto-sans-cyrillic-400-normal.ttf",
    "noto-sans-cyrillic-400-italic.ttf",
    "noto-sans-cyrillic-600-normal.ttf",
    "noto-sans-cyrillic-600-italic.ttf",
    "noto-sans-math-400-normal.ttf",
    "noto-sans-latin-ext-300-normal.ttf",
    "noto-sans-latin-ext-300-italic.ttf",
    "noto-sans-latin-ext-400-normal.ttf",
    "noto-sans-latin-ext-400-italic.ttf",
    "noto-sans-latin-ext-600-normal.ttf",
    "noto-sans-latin-ext-600-italic.ttf",
    "gsf-soft-latin-ext-400-normal.ttf",
    "gsf-soft-latin-ext-500-normal.ttf",
    "gsf-soft-latin-ext-600-normal.ttf",
    "gsf-soft-latin-ext-700-normal.ttf",
    "gsf-soft-latin-ext-800-normal.ttf",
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

const GSF_SOFT: &[Declared] = &[
    (false, 300, "gsf-soft-300-normal.ttf"),
    (false, 400, "gsf-soft-400-normal.ttf"),
    (false, 600, "gsf-soft-600-normal.ttf"),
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
    ("blocksuite:surface:Inter", GSF_SOFT),
    ("blocksuite:surface:Poppins", GSF_SOFT),
    ("blocksuite:surface:Satoshi", GSF_SOFT),
    ("blocksuite:surface:BebasNeue", GSF_SOFT),
    ("blocksuite:surface:OrelegaOne", GSF_SOFT),
    ("blocksuite:surface:ComicNeue", COMIC_NEUE),
    ("blocksuite:surface:Kalam", COMIC_NEUE),
    ("blocksuite:surface:Lora", LORA),
    ("blocksuite:surface:JetBrainsMono", JETBRAINS_MONO),
];

/// Noto Sans's Greek, Cyrillic and Latin Extended
/// (`@fontsource-variable/noto-sans`, its subset files pinned at each weight
/// a board face declares) and Noto Sans Math: `drawingBoard.css` declares the
/// four beside every board face, at its style and weight, for the characters
/// their unicode-range names (the files keep only those).
const NOTO_GREEK: &[Declared] = &[
    (false, 300, "noto-sans-greek-300-normal.ttf"),
    (true, 300, "noto-sans-greek-300-italic.ttf"),
    (false, 400, "noto-sans-greek-400-normal.ttf"),
    (true, 400, "noto-sans-greek-400-italic.ttf"),
    (false, 600, "noto-sans-greek-600-normal.ttf"),
    (true, 600, "noto-sans-greek-600-italic.ttf"),
];
const NOTO_CYRILLIC: &[Declared] = &[
    (false, 300, "noto-sans-cyrillic-300-normal.ttf"),
    (true, 300, "noto-sans-cyrillic-300-italic.ttf"),
    (false, 400, "noto-sans-cyrillic-400-normal.ttf"),
    (true, 400, "noto-sans-cyrillic-400-italic.ttf"),
    (false, 600, "noto-sans-cyrillic-600-normal.ttf"),
    (true, 600, "noto-sans-cyrillic-600-italic.ttf"),
];
const NOTO_MATH: &[Declared] = &[(false, 400, "noto-sans-math-400-normal.ttf")];
const NOTO_LATIN_EXT: &[Declared] = &[
    (false, 300, "noto-sans-latin-ext-300-normal.ttf"),
    (true, 300, "noto-sans-latin-ext-300-italic.ttf"),
    (false, 400, "noto-sans-latin-ext-400-normal.ttf"),
    (true, 400, "noto-sans-latin-ext-400-italic.ttf"),
    (false, 600, "noto-sans-latin-ext-600-normal.ttf"),
    (true, 600, "noto-sans-latin-ext-600-italic.ttf"),
];
/// In the order the CSS declares them beside a face; a later rule is tried
/// first.
const NOTO: &[&[Declared]] = &[NOTO_GREEK, NOTO_CYRILLIC, NOTO_MATH, NOTO_LATIN_EXT];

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

/// A board note's faces (`kinds::note`): `"Google Sans Flex Soft"` (`ROND 40`,
/// `wght 300..800`) pinned at the weights a note's text, its footnote numbers
/// and its missing-picture card take, then its Latin Extended file
/// ([GSF_SOFT_VARIABLE_EXT]), `"Fustat Variable"` at 400 for standalone
/// formula cards' host strut (`kinds::formula::layout::APP`), and Liberation
/// Mono, the open face in inline code's stack (plan §4).
const GSF_SOFT_VARIABLE: &[Declared] = &[
    (false, 400, "gsf-soft-400-normal.ttf"),
    (false, 500, "gsf-soft-500-normal.ttf"),
    (false, 600, "gsf-soft-600-normal.ttf"),
    (false, 700, "gsf-soft-700-normal.ttf"),
    (false, 800, "gsf-soft-800-normal.ttf"),
];
/// `"Google Sans Flex Soft"`'s Latin Extended file, declared before the latin
/// one (tried after it), for accented letters; kept to its range.
const GSF_SOFT_VARIABLE_EXT: &[Declared] = &[
    (false, 400, "gsf-soft-latin-ext-400-normal.ttf"),
    (false, 500, "gsf-soft-latin-ext-500-normal.ttf"),
    (false, 600, "gsf-soft-latin-ext-600-normal.ttf"),
    (false, 700, "gsf-soft-latin-ext-700-normal.ttf"),
    (false, 800, "gsf-soft-latin-ext-800-normal.ttf"),
];
const FUSTAT_APP: &[Declared] = &[(false, 400, "fustat-400-normal.ttf")];
const LIBERATION_MONO: &[Declared] = &[
    (false, 400, "LiberationMono-Regular.ttf"),
    (true, 400, "LiberationMono-Italic.ttf"),
    (false, 700, "LiberationMono-Bold.ttf"),
    (true, 700, "LiberationMono-BoldItalic.ttf"),
];
const NOTES: &[(&str, &[Declared])] = &[
    ("Google Sans Flex Soft", GSF_SOFT_VARIABLE),
    ("Fustat Variable", FUSTAT_APP),
    ("Liberation Mono", LIBERATION_MONO),
];

/// The server's faces (`scripts/fonts.py server`), read from their folder
/// on first use, in the order a character is looked for in them: Noto Sans
/// TC first (Epo, P5; the app's own CJK stack, `cjkFont.css`, also puts
/// Traditional Chinese first), then SC, JP and KR (each holding only what
/// the ones before it lack), at 400 and 600 as the app's CJK stack draws
/// them; then Noto Color Emoji.
const SERVER_CJK: &[&[Declared]] = &[
    &[
        (false, 400, "noto-sans-tc-400.ttf"),
        (false, 600, "noto-sans-tc-600.ttf"),
    ],
    &[
        (false, 400, "noto-sans-sc-400.ttf"),
        (false, 600, "noto-sans-sc-600.ttf"),
    ],
    &[
        (false, 400, "noto-sans-jp-400.ttf"),
        (false, 600, "noto-sans-jp-600.ttf"),
    ],
    &[
        (false, 400, "noto-sans-kr-400.ttf"),
        (false, 600, "noto-sans-kr-600.ttf"),
    ],
];
const SERVER_EMOJI: &[Declared] = &[(false, 400, EMOJI)];
const EMOJI: &str = "noto-color-emoji.ttf";
/// Every server face's file, in the order of their stores.
const SERVER: [&str; 9] = [
    "noto-sans-tc-400.ttf",
    "noto-sans-tc-600.ttf",
    "noto-sans-sc-400.ttf",
    "noto-sans-sc-600.ttf",
    "noto-sans-jp-400.ttf",
    "noto-sans-jp-600.ttf",
    "noto-sans-kr-400.ttf",
    "noto-sans-kr-600.ttf",
    EMOJI,
];

/// Chrome's synthetic oblique (`SkFont::setSkewX(-1/4)`).
const SYNTHETIC_SKEW: f32 = -0.25;

/// A registered face: its index among every face, the embedded ones first
/// ([FILES], then [KATEX_FILES]), then the server's ([SERVER]).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct FaceId(u8);

/// How many faces there are, embedded and the server's.
const FACES: usize = FILES.len() + KATEX_FILES.len() + SERVER.len();
const _: () = assert!(FACES <= 256);

/// Each face is the first and only one of its store.
fn first() -> FontId {
    FontId::from_u32(0)
}

impl FaceId {
    /// The face's index in [SERVER], for one of the server's.
    fn server(self) -> Option<usize> {
        usize::from(self.0).checked_sub(FILES.len() + KATEX_FILES.len())
    }
}

/// A face as a canvas font picked it.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Face {
    pub id: FaceId,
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

/// A face's store once read, or why it could not be.
type Loaded = Result<FontStore, String>;

/// Every face in a store of its own, registered the first time a board
/// draws with it or looks a character up in it, so a draw holds the faces it
/// uses only: an embedded face copied from the binary, a server face read
/// from its folder. A server face's character map is read alone first
/// ([Fonts::covers]), so a character the CJK faces lack (an emoji) reads
/// none of them. Not `Sync`: the stores cache shapes in cells, so share it
/// behind a lock or keep one per thread.
pub struct Fonts {
    server_dir: PathBuf,
    stores: [OnceCell<Loaded>; FACES],
    /// Each server face's `cmap` table alone, in a file of its own.
    cmaps: [OnceCell<Result<Vec<u8>, String>>; SERVER.len()],
}

impl Fonts {
    /// The embedded faces, and the server's from `server_dir` (the collab
    /// image's `COLLABORATION_PICTURE_FONTS`), each read the first time a
    /// board needs it; every one of them must be there.
    pub fn open(server_dir: &Path) -> Result<Fonts, Refusal> {
        for file in SERVER {
            let path = server_dir.join(file);
            if !path.is_file() {
                return Err(Refusal::Fonts(format!(
                    "{} is missing: scripts/fonts.py server writes it",
                    path.display()
                )));
            }
        }
        Ok(Fonts {
            server_dir: server_dir.to_owned(),
            stores: std::array::from_fn(|_| OnceCell::new()),
            cmaps: std::array::from_fn(|_| OnceCell::new()),
        })
    }

    /// [Fonts::open] on this checkout's `fonts/server`, where `pnpm
    /// test:collaboration` fetches the server's faces: for tests and tools.
    pub fn load() -> Result<Fonts, Refusal> {
        Fonts::open(&Path::new(env!("CARGO_MANIFEST_DIR")).join("fonts/server"))
    }

    /// A face's file name.
    fn name_of(id: FaceId) -> &'static str {
        match id.server() {
            Some(index) => SERVER[index],
            None => FILES
                .iter()
                .chain(KATEX_FILES)
                .nth(usize::from(id.0))
                .map_or("", |(name, _)| name),
        }
    }

    /// The store a face is in, registered on first use.
    fn store_of(&self, id: FaceId) -> Result<&FontStore, Refusal> {
        let loaded = self.stores[usize::from(id.0)].get_or_init(|| {
            let mut store = FontStore::new();
            let registered = match id.server() {
                Some(index) => {
                    let path = self.server_dir.join(SERVER[index]);
                    let bytes = std::fs::read(&path)
                        .map_err(|error| format!("{}: {error}", path.display()))?;
                    store.register(bytes)
                }
                None => {
                    let (_, bytes) = FILES
                        .iter()
                        .chain(KATEX_FILES)
                        .nth(usize::from(id.0))
                        .ok_or("no such face")?;
                    store.register_slice(bytes)
                }
            };
            registered.map_err(|error| format!("{}: {error}", Fonts::name_of(id)))?;
            Ok(store)
        });
        loaded
            .as_ref()
            .map_err(|error| Refusal::Fonts(error.clone()))
    }

    /// Whether a server face not read yet maps `c`, from its `cmap` alone
    /// (as skrifa reads a whole face's): its table directory and that table
    /// are read from the file and laid out as a face of one table.
    fn server_covers(&self, index: usize, c: char) -> Result<bool, Refusal> {
        let cmap = self.cmaps[index].get_or_init(|| {
            let path = self.server_dir.join(SERVER[index]);
            cmap_only(&path).map_err(|error| format!("{}: {error}", path.display()))
        });
        let cmap = cmap
            .as_ref()
            .map_err(|error| Refusal::Fonts(error.clone()))?;
        let font = skrifa::FontRef::new(cmap).map_err(|error| Refusal::Fonts(error.to_string()))?;
        use skrifa::MetadataProvider;
        Ok(font
            .charmap()
            .map(c)
            .is_some_and(|glyph| glyph.to_u32() != 0))
    }

    fn file(&self, file: &str) -> Result<FaceId, Refusal> {
        FILES
            .iter()
            .chain(KATEX_FILES)
            .map(|(name, _)| *name)
            .chain(SERVER)
            .position(|name| name == file)
            .and_then(|index| u8::try_from(index).ok())
            .map(FaceId)
            .ok_or_else(|| Refusal::Fonts(format!("{file} is not a face")))
    }

    fn declared(&self, declared: &[Declared], weight: u16, italic: bool) -> Result<Face, Refusal> {
        let ((_, _, file), synthetic) =
            select(declared, weight, italic).ok_or_else(|| Refusal::Fonts("no faces".into()))?;
        Ok(Face {
            id: self.file(file)?,
            skew: if synthetic { SYNTHETIC_SKEW } else { 0.0 },
        })
    }

    /// The face a canvas font `style weight family` draws with (`family` as
    /// BlockSuite stores it, `blocksuite:surface:Inter`, or a [SYSTEM]
    /// family).
    pub fn face(&self, family: &str, weight: u16, italic: bool) -> Result<Face, Refusal> {
        Ok(self.chain(family, weight, italic)?.0)
    }

    /// A canvas font's face and the faces a character is looked for in, in
    /// order. A board family's Noto faces come first, as the CSS declares
    /// them after its own (so tried first, for their few characters), at the
    /// style and weight of the face it picked (slanted as it is); any other
    /// family's come after it, picked by CSS matching. The server's faces
    /// end every chain.
    pub fn chain(
        &self,
        family: &str,
        weight: u16,
        italic: bool,
    ) -> Result<(Face, Vec<Face>), Refusal> {
        if let Some((_, declared)) = FAMILIES.iter().find(|(name, _)| *name == family) {
            let ((style, picked, file), synthetic) =
                select(declared, weight, italic).ok_or_else(|| Refusal::Font(family.to_owned()))?;
            let skew = if synthetic { SYNTHETIC_SKEW } else { 0.0 };
            let face = Face {
                id: self.file(file)?,
                skew,
            };
            let mut chain = Vec::new();
            for noto in NOTO.iter().rev() {
                // The math face's one file is declared at every face's style
                // and weight: picked as the face was, never slanted itself.
                let file = noto
                    .iter()
                    .find(|(i, w, _)| (*i, *w) == (style, picked))
                    .or_else(|| noto.first().filter(|_| noto.len() == 1))
                    .map(|(_, _, file)| *file)
                    .ok_or_else(|| Refusal::Font(family.to_owned()))?;
                chain.push(Face {
                    id: self.file(file)?,
                    skew,
                });
            }
            chain.push(face);
            chain.extend(self.server_chain(weight, italic)?);
            return Ok((face, chain));
        }
        let declared = SYSTEM
            .iter()
            .chain(NOTES)
            .find(|(name, _)| *name == family)
            .map(|(_, declared)| *declared)
            .ok_or_else(|| Refusal::Font(family.to_owned()))?;
        let face = self
            .declared(declared, weight, italic)
            .map_err(|_| Refusal::Font(family.to_owned()))?;
        let mut chain = vec![face];
        if std::ptr::eq(declared, GSF_SOFT_VARIABLE) {
            chain.push(self.declared(GSF_SOFT_VARIABLE_EXT, weight, italic)?);
        }
        chain.extend(self.tail(weight, italic)?);
        Ok((face, chain))
    }

    /// What every face but a board family's falls back to: the Noto faces
    /// by CSS matching, then the server's.
    fn tail(&self, weight: u16, italic: bool) -> Result<Vec<Face>, Refusal> {
        let mut chain = NOTO
            .iter()
            .map(|noto| self.declared(noto, weight, italic))
            .collect::<Result<Vec<_>, _>>()?;
        chain.extend(self.server_chain(weight, italic)?);
        Ok(chain)
    }

    /// The CJK faces at the weight CSS matching picks, then the emoji; an
    /// italic slanted, as Chrome slants a fallback face without one.
    fn server_chain(&self, weight: u16, italic: bool) -> Result<Vec<Face>, Refusal> {
        SERVER_CJK
            .iter()
            .chain([&SERVER_EMOJI])
            .map(|declared| self.declared(declared, weight, italic))
            .collect()
    }

    /// Whether `face` draws `c`: its file's cmap has it. A server face not
    /// read yet is looked in by its cmap alone.
    pub fn covers(&self, face: Face, c: char) -> Result<bool, Refusal> {
        let id = face.id;
        if let Some(index) = id.server()
            && self.stores[usize::from(id.0)].get().is_none()
        {
            return self.server_covers(index, c);
        }
        self.store_of(id)?
            .covers(first(), c)
            .map_err(|error| Refusal::Fonts(error.to_string()))
    }

    /// Whether `id` is the colour emoji face, whose glyphs are COLRv1
    /// paintings ([crate::paint]).
    pub fn is_colour(&self, id: FaceId) -> bool {
        id.server() == Some(SERVER.len() - 1)
    }

    /// `text` shaped in `id` at `size`, left to right (HarfBuzz's defaults
    /// and `features`).
    pub fn shape(
        &self,
        id: FaceId,
        text: &str,
        size: f32,
        features: &[ShapeFeature],
    ) -> Result<Vec<ShapedGlyph>, Refusal> {
        shape_with_direction(
            self.store_of(id)?,
            first(),
            text,
            size,
            features,
            ShapeDirection::Ltr,
        )
        .map_err(|error| Refusal::Fonts(error.to_string()))
    }

    /// A glyph's outline, in font units (y up).
    pub fn outline(&self, id: FaceId, glyph: u16) -> Result<GlyphOutline, Refusal> {
        self.store_of(id)?
            .outline_glyph(first(), glyph)
            .map_err(|error| Refusal::Fonts(error.to_string()))
    }

    pub fn metrics(&self, id: FaceId) -> Result<&FontMetrics, Refusal> {
        self.store_of(id)?
            .metrics(first())
            .map_err(|error| Refusal::Fonts(error.to_string()))
    }

    /// The face's file, for what the store does not read (COLR, CPAL).
    pub fn bytes(&self, id: FaceId) -> Result<&[u8], Refusal> {
        self.store_of(id)?
            .font_bytes(first())
            .map_err(|error| Refusal::Fonts(error.to_string()))
    }

    pub fn vertical(&self, face: Face, size: f64) -> Result<Vertical, Refusal> {
        self.vertical_at(face, size, 1.0)
    }

    /// The same metrics as the page lays them out at a device scale: Chrome
    /// rounds them in device pixels, so at 2 a half pixel is kept (a note's
    /// DOM, `kinds::note`).
    pub fn vertical_at(&self, face: Face, size: f64, device: f64) -> Result<Vertical, Refusal> {
        let metrics = self.metrics(face.id)?;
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

/// A face file's `cmap` table alone, as a face of that one table: its
/// table directory read, then the table (a CJK face's is under 100 KB of its
/// 7 MB).
fn cmap_only(path: &Path) -> std::io::Result<Vec<u8>> {
    use std::io::{Read, Seek, SeekFrom};
    let invalid =
        |what: &str| std::io::Error::new(std::io::ErrorKind::InvalidData, what.to_owned());
    let mut file = std::fs::File::open(path)?;
    let mut header = [0; 12];
    file.read_exact(&mut header)?;
    let tables = usize::from(u16::from_be_bytes([header[4], header[5]]));
    let mut records = vec![0; tables * 16];
    file.read_exact(&mut records)?;
    let record = records
        .as_chunks::<16>()
        .0
        .iter()
        .find(|record| &record[..4] == b"cmap")
        .ok_or_else(|| invalid("no cmap"))?;
    let word = |at: usize| {
        u32::from_be_bytes([record[at], record[at + 1], record[at + 2], record[at + 3]])
    };
    let (offset, length) = (word(8), word(12));
    // sfnt version, one table, its record at 12 and the table at 28.
    let mut out = Vec::with_capacity(28 + length as usize);
    out.extend(&header[..4]);
    out.extend([0, 1, 0, 16, 0, 0, 0, 0]);
    out.extend(b"cmap");
    out.extend(word(4).to_be_bytes());
    out.extend(28u32.to_be_bytes());
    out.extend(length.to_be_bytes());
    file.seek(SeekFrom::Start(u64::from(offset)))?;
    file.take(u64::from(length)).read_to_end(&mut out)?;
    if out.len() != 28 + length as usize {
        return Err(invalid("a cut cmap"));
    }
    Ok(out)
}

/// CSS font matching over one family's faces: italic faces for italic (else
/// normal ones, slanted), normal for normal (else italic), then the nearest
/// weight in CSS Fonts 4's order. The face and whether it is slanted.
fn select(declared: &[Declared], weight: u16, italic: bool) -> Option<(Declared, bool)> {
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
        .map(|face| (*face, synthetic))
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
        let ((_, own, file), synthetic) =
            select(declared, weight, italic).ok_or_else(|| Refusal::Font(family.to_owned()))?;
        if weight >= BOLD_THRESHOLD && own < BOLD_THRESHOLD {
            return Err(Refusal::Unsupported(format!("bold {family}")));
        }
        Ok(Face {
            id: self.file(file)?,
            skew: if synthetic { SYNTHETIC_SKEW } else { 0.0 },
        })
    }

    /// The faces a formula's text looks a character up in: its KaTeX face,
    /// then `.katex`'s Times New Roman (Liberation Serif), and the faces every
    /// text falls back to, matched at the text's weight and style. Chrome
    /// falls back to the device's faces there (CJK in `\text` among them).
    pub fn katex_chain(&self, face: Face, weight: u16, italic: bool) -> Result<Vec<Face>, Refusal> {
        let mut chain = vec![face, self.declared(LIBERATION_SERIF, weight, italic)?];
        chain.extend(self.tail(weight, italic)?);
        Ok(chain)
    }
}

#[cfg(test)]
mod tests {
    use skrifa::MetadataProvider;

    use super::*;

    impl Fonts {
        /// The file a face was read from.
        pub(crate) fn name(&self, id: FaceId) -> &'static str {
            Fonts::name_of(id)
        }
    }

    #[test]
    fn katex_faces_go_by_their_declarations() {
        let fonts = Fonts::load().unwrap();
        let file = |family, weight, italic| {
            let face = fonts.katex(family, weight, italic).unwrap();
            (fonts.name(face.id), face.skew)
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
        let file = |declared, weight, italic| {
            let ((_, _, file), synthetic) = select(declared, weight, italic).unwrap();
            (file, synthetic)
        };
        assert_eq!(
            file(GSF_SOFT, 500, false),
            ("gsf-soft-400-normal.ttf", false)
        );
        assert_eq!(
            file(GSF_SOFT, 700, false),
            ("gsf-soft-600-normal.ttf", false)
        );
        assert_eq!(file(GSF_SOFT, 300, true), ("gsf-soft-300-normal.ttf", true));
        assert_eq!(
            file(COMIC_NEUE, 700, true),
            ("comic-neue-700-italic.ttf", false)
        );
        assert_eq!(file(LORA, 300, false), ("lora-400-normal.ttf", false));
        assert_eq!(file(LORA, 500, true), ("lora-400-italic.ttf", false));
        // CJK as the app's own stack draws it: 500 Regular, 600 on Semibold.
        assert_eq!(
            file(SERVER_CJK[0], 500, false),
            ("noto-sans-tc-400.ttf", false)
        );
        assert_eq!(
            file(SERVER_CJK[0], 700, false),
            ("noto-sans-tc-600.ttf", false)
        );
    }

    #[test]
    fn every_face_loads_and_gsf_soft_rounds_as_chrome() {
        let fonts = Fonts::load().unwrap();
        let face = fonts.face("blocksuite:surface:Inter", 400, false).unwrap();
        // GSF Soft: ascent 1932, descent 572 per 2000; 15.456 rounds to 15, 4.576 to 5.
        let vertical = fonts.vertical(face, 16.0).unwrap();
        assert_eq!(
            (vertical.ascent, vertical.descent, vertical.line_gap),
            (15.0, 5.0, 0.0)
        );
        assert_eq!(
            fonts.face("Comic Sans", 400, false),
            Err(Refusal::Font("Comic Sans".into()))
        );
        for file in SERVER {
            let face = fonts.file(file).unwrap();
            assert!(fonts.metrics(face).unwrap().units_per_em > 0, "{file}");
        }
    }

    /// A board face's chain mirrors its CSS: its Noto faces at its own style
    /// and weight, tried first (declared last), slanted as it is; the CJK
    /// faces at the weight the app's stack draws, then the emoji.
    #[test]
    fn chains_follow_the_board_css() {
        let fonts = Fonts::load().unwrap();
        let names = |family, weight, italic| {
            let (_, chain) = fonts.chain(family, weight, italic).unwrap();
            chain
                .iter()
                .map(|face| (fonts.name(face.id), face.skew))
                .collect::<Vec<_>>()
        };
        let slant = SYNTHETIC_SKEW;
        assert_eq!(
            names("blocksuite:surface:Inter", 700, true),
            [
                ("noto-sans-latin-ext-600-normal.ttf", slant),
                ("noto-sans-math-400-normal.ttf", slant),
                ("noto-sans-cyrillic-600-normal.ttf", slant),
                ("noto-sans-greek-600-normal.ttf", slant),
                ("gsf-soft-600-normal.ttf", slant),
                ("noto-sans-tc-600.ttf", slant),
                ("noto-sans-sc-600.ttf", slant),
                ("noto-sans-jp-600.ttf", slant),
                ("noto-sans-kr-600.ttf", slant),
                ("noto-color-emoji.ttf", slant),
            ]
        );
        assert_eq!(
            names("blocksuite:surface:Lora", 400, true)[..5],
            [
                ("noto-sans-latin-ext-400-italic.ttf", 0.0),
                ("noto-sans-math-400-normal.ttf", 0.0),
                ("noto-sans-cyrillic-400-italic.ttf", 0.0),
                ("noto-sans-greek-400-italic.ttf", 0.0),
                ("lora-400-italic.ttf", 0.0),
            ]
        );
        assert_eq!(
            names("Google Sans Flex Soft", 500, false)[..7],
            [
                ("gsf-soft-500-normal.ttf", 0.0),
                ("gsf-soft-latin-ext-500-normal.ttf", 0.0),
                ("noto-sans-greek-400-normal.ttf", 0.0),
                ("noto-sans-cyrillic-400-normal.ttf", 0.0),
                ("noto-sans-math-400-normal.ttf", 0.0),
                ("noto-sans-latin-ext-400-normal.ttf", 0.0),
                ("noto-sans-tc-400.ttf", 0.0),
            ]
        );
    }

    /// The faces here are the ones `drawingBoard.css` declares, named as
    /// `scripts/fonts.py` names their converted files; beside each board
    /// face, the four Noto faces at its style and weight, whose files hold
    /// only what their unicode-range names.
    #[test]
    fn faces_match_the_board_css() {
        let css = std::fs::read_to_string(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../src/features/blocksuite/drawingBoard.css"
        ))
        .unwrap();
        let fonts = Fonts::load().unwrap();
        let (mut declared, mut noto) = (Vec::new(), Vec::new());
        for block in css.split("@font-face").skip(1) {
            let block = &block[..block.find('}').unwrap()];
            let field = |name: &str| {
                let start = block.find(&format!("{name}:"))? + name.len() + 1;
                Some(block[start..].split(';').next()?.trim().to_owned())
            };
            let family = field("font-family").unwrap().trim_matches('"').to_owned();
            let italic = field("font-style").unwrap() == "italic";
            let weight: u16 = field("font-weight").unwrap().parse().unwrap();
            let url = field("src").unwrap();
            let url = url.split('"').nth(1).unwrap();
            let stem = url.rsplit('/').next().unwrap().trim_end_matches(".woff2");
            let stem = if stem.contains("-latin-ext-") {
                stem.to_owned()
            } else {
                stem.replace("-latin-", "-")
            };
            let style = if italic { "italic" } else { "normal" };
            let file = format!("{}.ttf", stem.replace("-wght-", &format!("-{weight}-")));
            match field("unicode-range") {
                None => declared.push((family, italic, weight, file)),
                Some(range) => {
                    let named: Vec<(u32, u32)> = range
                        .split(',')
                        .map(|part| {
                            let part = part.trim().trim_start_matches("U+");
                            let (first, last) = part.split_once('-').unwrap_or((part, part));
                            let hex = |n| u32::from_str_radix(n, 16).unwrap();
                            (hex(first), hex(last))
                        })
                        .collect();
                    let bytes = fonts.bytes(fonts.file(&file).unwrap()).unwrap();
                    let charmap = skrifa::FontRef::new(bytes).unwrap().charmap();
                    for (point, _) in charmap.mappings() {
                        assert!(
                            named.iter().any(|(a, b)| (*a..=*b).contains(&point)),
                            "{file} draws U+{point:04X} outside its range"
                        );
                    }
                    noto.push((family, italic, weight, file, style));
                }
            }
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
        let mut expected: Vec<_> = ours
            .iter()
            .flat_map(|(family, italic, weight, _)| {
                let style = if *italic { "italic" } else { "normal" };
                ["greek", "cyrillic", "latin-ext"]
                    .map(|set| format!("noto-sans-{set}-{weight}-{style}.ttf"))
                    .into_iter()
                    .chain(["noto-sans-math-400-normal.ttf".to_owned()])
                    .map(|file| (family.clone(), *italic, *weight, file, style))
                    .collect::<Vec<_>>()
            })
            .collect();
        noto.sort();
        expected.sort();
        assert_eq!(noto, expected);
    }

    /// The faces' characters, as skrifa reads their cmaps.
    fn coverage(bytes: &[u8]) -> std::collections::BTreeSet<u32> {
        skrifa::FontRef::new(bytes)
            .unwrap()
            .charmap()
            .mappings()
            .map(|(point, _)| point)
            .collect()
    }

    /// The table (`characters.rs`, and the browser's
    /// `boardCharacters.generated.ts`) is what the faces say: every
    /// character all faces a text starts in draw, or one every text falls
    /// back to draws, less right-to-left and complex scripts and private
    /// use; tab, the line breaks and what shaping hides.
    #[test]
    fn the_character_table_is_the_faces() {
        use unicode_bidi::{BidiClass, bidi_class};
        let fonts = Fonts::load().unwrap();
        let mut starts: Option<std::collections::BTreeSet<u32>> = None;
        let mut falls = std::collections::BTreeSet::new();
        // A Noto set holds what all its files hold, as a text in any style
        // falls back to one of them.
        for noto in NOTO {
            let mut held: Option<std::collections::BTreeSet<u32>> = None;
            for (_, _, file) in *noto {
                let own = coverage(fonts.bytes(fonts.file(file).unwrap()).unwrap());
                held = Some(match held {
                    Some(held) => held.intersection(&own).copied().collect(),
                    None => own,
                });
            }
            falls.extend(held.unwrap());
        }
        for (file, bytes) in FILES {
            // A note's Latin Extended adds nothing: every board face lacks
            // what it holds, which the Noto Latin Extended face has.
            if file.starts_with("noto-sans-")
                || file.starts_with("gsf-soft-latin-ext-")
                || file.starts_with("fustat-")
            {
                continue;
            }
            let own = coverage(bytes);
            starts = Some(match starts {
                Some(held) => held.intersection(&own).copied().collect(),
                None => own,
            });
        }
        for file in SERVER {
            falls.extend(coverage(fonts.bytes(fonts.file(file).unwrap()).unwrap()));
        }
        let refused = |c: char| {
            use BidiClass::*;
            let point = u32::from(c);
            matches!(
                bidi_class(c),
                R | AL | RLE | LRE | RLO | LRO | PDF | RLI | LRI | FSI | PDI
            ) || [
                (0x900, 0xDFF),
                (0xE00, 0xE7F),
                (0xA8E0, 0xA8FF),
                (0x1CD0, 0x1CFF),
            ]
            .iter()
            .any(|(a, b)| (*a..=*b).contains(&point))
                || (0xE000..=0xF8FF).contains(&point)
                || point >= 0xF0000
        };
        let expected: Vec<u32> = (0..=0x10FFFF)
            .filter_map(char::from_u32)
            .filter(|c| {
                let point = u32::from(*c);
                (starts.as_ref().unwrap().contains(&point)
                    || falls.contains(&point)
                    || matches!(c, '\t' | '\n' | '\r')
                    || crate::text::default_ignorable(*c))
                    && !refused(*c)
            })
            .map(u32::from)
            .collect();
        let held: Vec<u32> = crate::characters::DRAWABLE
            .chunks(2)
            .flat_map(|run| run[0]..=run[1])
            .collect();
        assert_eq!(held.len(), expected.len());
        assert!(held == expected, "characters.rs is not the faces' table");
        // The browser's table is the same runs.
        let ts = std::fs::read_to_string(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../src/features/blocksuite/boardCharacters.generated.ts"
        ))
        .unwrap();
        let body = &ts[ts.find("= [").unwrap() + 3..ts.rfind(']').unwrap()];
        let browser: Vec<u32> = body
            .split(',')
            .map(str::trim)
            .filter(|n| !n.is_empty())
            .map(|n| u32::from_str_radix(n.trim_start_matches("0x"), 16).unwrap())
            .collect();
        assert_eq!(browser, crate::characters::DRAWABLE);
    }

    /// A server face is read whole only once a board draws with it: whether
    /// it has a character is read from its `cmap` alone, which answers as
    /// the whole face does, so an emoji after Inter reads no CJK face.
    #[test]
    fn server_faces_are_read_when_drawn_with() {
        let fonts = Fonts::load().unwrap();
        let whole = Fonts::load().unwrap();
        let held: Vec<char> = crate::characters::DRAWABLE
            .chunks(2)
            .flat_map(|run| run[0]..=run[1])
            .filter_map(char::from_u32)
            .step_by(5)
            .chain(['😀', 'A', '中', '한', 'あ'])
            .collect();
        for (index, file) in SERVER.iter().enumerate() {
            let store = whole.store_of(whole.file(file).unwrap()).unwrap();
            for &c in &held {
                let alone = fonts.server_covers(index, c).unwrap();
                assert_eq!(
                    alone,
                    store.covers(first(), c).unwrap(),
                    "{file} U+{:04X}",
                    u32::from(c)
                );
            }
        }
        assert!(fonts.stores.iter().all(|store| store.get().is_none()));

        let (_, chain) = fonts.chain("blocksuite:surface:Inter", 400, false).unwrap();
        let emoji = chain
            .iter()
            .find(|face| fonts.covers(**face, '😀').unwrap())
            .unwrap();
        fonts.shape(emoji.id, "😀", 16.0, &[]).unwrap();
        let read: Vec<&str> = SERVER
            .iter()
            .filter(|file| {
                fonts.stores[usize::from(fonts.file(file).unwrap().0)]
                    .get()
                    .is_some()
            })
            .copied()
            .collect();
        assert_eq!(read, [EMOJI]);
    }

    /// Every character a board may hold draws a real glyph (none is
    /// `.notdef`) in every face's chain: a board family's, a note's, a
    /// label's and a formula's.
    #[test]
    fn every_held_character_has_a_glyph() {
        let fonts = Fonts::load().unwrap();
        let mut chains: Vec<(&str, Vec<Face>)> = Vec::new();
        for (family, weight, italic) in [
            ("blocksuite:surface:Inter", 400, false),
            ("blocksuite:surface:ComicNeue", 700, true),
            ("blocksuite:surface:Lora", 400, false),
            ("blocksuite:surface:JetBrainsMono", 300, true),
            ("Google Sans Flex Soft", 400, false),
            ("Fustat Variable", 400, false),
            ("Liberation Mono", 400, false),
            ("Arial", 400, false),
            ("Times New Roman", 700, true),
        ] {
            chains.push((family, fonts.chain(family, weight, italic).unwrap().1));
        }
        for family in ["KaTeX_Main", "KaTeX_Math"] {
            let face = fonts.katex(family, 400, true).unwrap();
            chains.push((family, fonts.katex_chain(face, 400, true).unwrap()));
        }
        let drawn = crate::characters::DRAWABLE
            .chunks(2)
            .flat_map(|run| run[0]..=run[1])
            .filter_map(char::from_u32)
            .filter(|c| !(c.is_ascii_control() || crate::text::default_ignorable(*c)));
        for c in drawn {
            for (family, chain) in &chains {
                let found = chain.iter().any(|face| fonts.covers(*face, c).unwrap());
                assert!(found, "{family} has no glyph for U+{:04X}", u32::from(c));
            }
        }
    }
}
