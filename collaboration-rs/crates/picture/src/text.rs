//! Text as a board's canvas measures and breaks it: a canvas font's widths
//! (`measureText`, shaped with rustybuzz on the browser's own font files),
//! its line metrics, and BlockSuite's wrap (`affine/gfx/text/src/
//! element-renderer/utils.ts`), ported line for line. Notes' lines break as
//! Chrome breaks a page's text, by ICU's rules ([line_breaks]).

use std::cell::RefCell;
use std::collections::HashMap;

use icu_segmenter::options::{LineBreakOptions, LineBreakStrictness};
use icu_segmenter::{GraphemeClusterSegmenter, LineSegmenter};
use ooxml_text::ShapeFeature;

use crate::display::PlacedGlyph;
use crate::fonts::{Face, Fonts, Vertical};
use crate::{Refusal, refused};

/// A canvas font (`ctx.font`): one face at one size, in CSS pixels, and the
/// faces a character it lacks is drawn in ([Fonts::chain]).
pub struct Font<'a> {
    pub fonts: &'a Fonts,
    /// The first available face, whose metrics the line takes.
    pub face: Face,
    pub chain: Vec<Face>,
    pub size: f64,
    /// BlockSuite's `charWidth` cache, by first UTF-16 unit.
    chars: RefCell<HashMap<u16, f64>>,
}

/// Line metrics as BlockSuite measures them in the DOM and on a canvas
/// (`measureTextInDOM`, `getFontMetrics`).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct LineMetrics {
    /// A span's height: the rounded ascent and descent.
    pub line_height: f64,
    /// A div's height less the span's: the rounded line gap.
    pub line_gap: f64,
    /// `fontBoundingBoxAscent`.
    pub ascent: f64,
    /// The descent, which the ideographic baseline sits on.
    pub descent: f64,
}

impl<'a> Font<'a> {
    /// The face a board font names, at `size`.
    pub fn new(
        fonts: &'a Fonts,
        family: &str,
        weight: &str,
        italic: bool,
        size: f64,
    ) -> Result<Font<'a>, Refusal> {
        let weight: u16 = weight
            .parse()
            .map_err(|_| Refusal::Board(format!("font weight {weight:?}")))?;
        let (face, chain) = fonts.chain(family, weight, italic)?;
        Ok(Font {
            fonts,
            face,
            chain,
            size,
            chars: RefCell::new(HashMap::new()),
        })
    }

    /// As BlockSuite measures them at the size drawn (local change 91), at
    /// the font's own line spacing (94), with Chrome's rounding at that size.
    pub fn metrics(&self) -> Result<LineMetrics, Refusal> {
        let Vertical {
            ascent,
            descent,
            line_gap,
        } = self.fonts.vertical(self.face, self.size)?;
        Ok(LineMetrics {
            line_height: ascent + descent,
            line_gap,
            ascent,
            descent,
        })
    }

    /// `measureText(text).width`.
    pub fn width(&self, text: &str) -> Result<f64, Refusal> {
        Ok(self.shape(text)?.1)
    }

    /// The glyphs `fillText` lays from the origin, and their advance.
    pub fn shape(&self, text: &str) -> Result<(Vec<PlacedGlyph>, f64), Refusal> {
        self.shape_with(text, &[])
    }

    /// [Font::shape] with `features` (a board note's `no_ligatures`).
    pub fn shape_with(
        &self,
        text: &str,
        features: &[ShapeFeature],
    ) -> Result<(Vec<PlacedGlyph>, f64), Refusal> {
        // A canvas draws and measures its ASCII whitespace as spaces.
        let text: String = text
            .chars()
            .map(|c| {
                if matches!(c, '\t' | '\n' | '\x0C' | '\r') {
                    ' '
                } else {
                    c
                }
            })
            .collect();
        Ok(laid(shape(
            self.fonts,
            &self.chain,
            &text,
            self.size,
            features,
        )?))
    }

    /// `text` shaped once as the page shapes a run, untouched, with
    /// `features`: each glyph with the byte offset its cluster starts at and
    /// its advance. A note's lines are measured and placed from these
    /// (`kinds::note`).
    pub fn clusters(
        &self,
        text: &str,
        features: &[ShapeFeature],
    ) -> Result<Vec<(usize, PlacedGlyph, f64)>, Refusal> {
        shape(self.fonts, &self.chain, text, self.size, features)
    }

    /// `charWidth.calculate`: a character's width, kept by its first UTF-16
    /// unit as BlockSuite keeps it.
    fn char_width(&self, c: char) -> Result<f64, Refusal> {
        let mut units = [0u16; 2];
        let key = c.encode_utf16(&mut units)[0];
        if let Some(width) = self.chars.borrow().get(&key) {
            return Ok(*width);
        }
        let width = self.width(c.encode_utf8(&mut [0; 4]))?;
        self.chars.borrow_mut().insert(key, width);
        Ok(width)
    }

    /// `getTextWidth`: the widest of its lines, tabs as eight spaces.
    pub fn text_width(&self, text: &str) -> Result<f64, Refusal> {
        let mut width = 0f64;
        for line in normalize(text).split('\n') {
            width = width.max(self.width(line)?);
        }
        Ok(width)
    }

    /// `wrapText`: `text` broken to `max_width`, lines joined by `\n`.
    pub fn wrap(&self, text: &str, max_width: f64) -> Result<String, Refusal> {
        if !max_width.is_finite() || max_width < 0.0 {
            return Ok(text.to_owned());
        }
        let mut lines: Vec<String> = Vec::new();
        let space_width = self.width(" ")?;
        let push = |lines: &mut Vec<String>, line: &str| {
            if !js_trim(line).is_empty() {
                lines.push(line.to_owned());
            }
        };
        let mut current = String::new();
        let mut till_now: f64;
        for original in text.split('\n') {
            if self.text_width(original)? <= max_width {
                lines.push(original.to_owned());
                continue;
            }
            let mut words = tokens(original);
            current.clear();
            till_now = 0.0;
            let mut index = 0;
            while index < words.len() {
                let word_width = self.width(&words[index])?;
                if word_width == max_width {
                    push(&mut lines, &words[index]);
                    index += 1;
                } else if word_width > max_width {
                    push(&mut lines, &current);
                    current.clear();
                    till_now = 0.0;
                    while let Some(c) = words[index].chars().next() {
                        let width = self.char_width(c)?;
                        till_now += width;
                        words[index].drain(..c.len_utf8());
                        if till_now >= max_width {
                            push(&mut lines, &current);
                            current = c.to_string();
                            till_now = width;
                        } else {
                            current.push(c);
                        }
                    }
                    if till_now + space_width >= max_width {
                        push(&mut lines, &current);
                        current.clear();
                        till_now = 0.0;
                    } else if !current.ends_with('-') {
                        current.push(' ');
                        till_now += space_width;
                    }
                    index += 1;
                } else {
                    while till_now < max_width && index < words.len() {
                        let word = words[index].clone();
                        till_now = self.width(&format!("{current}{word}"))?;
                        if till_now > max_width {
                            push(&mut lines, &current);
                            current.clear();
                            till_now = 0.0;
                            break;
                        }
                        index += 1;
                        let append_space = !word.ends_with('-');
                        current.push_str(&word);
                        if append_space {
                            current.push(' ');
                        }
                        if till_now + space_width >= max_width {
                            if append_space {
                                current.pop();
                            }
                            lines.push(std::mem::take(&mut current));
                            till_now = 0.0;
                            break;
                        }
                    }
                }
            }
            if current.ends_with(' ') {
                current.pop();
                push(&mut lines, &current);
            }
        }
        Ok(lines.join("\n"))
    }
}

/// Shaped glyphs laid from the origin, and their advance.
pub fn laid(shaped: Vec<(usize, PlacedGlyph, f64)>) -> (Vec<PlacedGlyph>, f64) {
    let mut x = 0f64;
    let glyphs = shaped
        .into_iter()
        .map(|(_, glyph, advance)| {
            let placed = PlacedGlyph {
                x: (x + f64::from(glyph.x)) as f32,
                ..glyph
            };
            x += advance;
            placed
        })
        .collect();
    (glyphs, x)
}

/// `text` shaped at `size` as Chrome shapes a run with fallback: each
/// grapheme cluster in the first face of `chain` that draws all of it (one
/// asking for emoji presentation, U+FE0F, in the emoji face first, as
/// Chrome's segmenter does), consecutive clusters of one face shaped
/// together. Each glyph with the byte offset its cluster starts at (in
/// `text`), its face, its offset (y down) and its advance. A character a
/// board may not hold is refused ([refused]).
pub fn shape(
    fonts: &Fonts,
    chain: &[Face],
    text: &str,
    size: f64,
    features: &[ShapeFeature],
) -> Result<Vec<(usize, PlacedGlyph, f64)>, Refusal> {
    if let Some(c) = refused(text) {
        return Err(Refusal::Character(c));
    }
    shape_held(fonts, chain, text, size, features)
}

/// [shape] for a text whose characters its caller has checked against what
/// it draws them in (a formula's, `kinds::formula`).
pub fn shape_held(
    fonts: &Fonts,
    chain: &[Face],
    text: &str,
    size: f64,
    features: &[ShapeFeature],
) -> Result<Vec<(usize, PlacedGlyph, f64)>, Refusal> {
    let mut glyphs = Vec::new();
    for (start, end, face) in runs(fonts, chain, text)? {
        for glyph in fonts.shape(face.id, &text[start..end], size as f32, features)? {
            let id = u16::try_from(glyph.glyph_id)
                .map_err(|_| Refusal::Fonts(format!("glyph {}", glyph.glyph_id)))?;
            glyphs.push((
                start + glyph.cluster as usize,
                PlacedGlyph {
                    face,
                    id,
                    x: glyph.x_offset,
                    // Shaped offsets are y up; the run is y down.
                    y: -glyph.y_offset,
                },
                f64::from(glyph.x_advance),
            ));
        }
    }
    Ok(glyphs)
}

/// `text` as runs of one face each: start, end and face.
fn runs(fonts: &Fonts, chain: &[Face], text: &str) -> Result<Vec<(usize, usize, Face)>, Refusal> {
    let Some(&first) = chain.first() else {
        return Err(Refusal::Fonts("a font with no faces".into()));
    };
    let mut runs: Vec<(usize, usize, Face)> = Vec::new();
    // ASCII's clusters are its characters (CR LF draws as spaces either way).
    let bounds: Vec<usize> = if text.is_ascii() {
        (1..=text.len()).collect()
    } else {
        graphemes(text)
    };
    let mut start = 0;
    for end in bounds {
        // A cluster that draws nothing keeps the face before it.
        let face = match pick(fonts, chain, &text[start..end])? {
            Some(face) => face,
            None => runs.last().map_or(first, |run| run.2),
        };
        match runs.last_mut() {
            Some(run) if run.2 == face => run.1 = end,
            _ => runs.push((start, end, face)),
        }
        start = end;
    }
    Ok(runs)
}

/// The face that draws all of `cluster`; none for one that draws nothing.
fn pick(fonts: &Fonts, chain: &[Face], cluster: &str) -> Result<Option<Face>, Refusal> {
    let drawn: Vec<char> = cluster
        .chars()
        .filter(|c| !(c.is_ascii_control() || default_ignorable(*c)))
        .collect();
    let Some(&lead) = drawn.first() else {
        return Ok(None);
    };
    let covers = |face: Face| -> Result<bool, Refusal> {
        for c in &drawn {
            if !fonts.covers(face, *c)? {
                return Ok(false);
            }
        }
        Ok(true)
    };
    if cluster.contains('\u{FE0F}')
        && let Some(&emoji) = chain.iter().find(|face| fonts.is_colour(face.id))
        && covers(emoji)?
    {
        return Ok(Some(emoji));
    }
    for &face in chain {
        if covers(face)? {
            return Ok(Some(face));
        }
    }
    // Each character the table lists, every chain draws
    // (`every_held_character_has_a_glyph`); a cluster whose characters no
    // one face holds together is refused all the same.
    Err(Refusal::Character(lead))
}

/// Where a page's line may break in `text`, as Chrome takes it from ICU for
/// `line-break: auto` (UAX #14 with CJ as ID, so before small kana: ICU4X's
/// normal rules), plus `white-space: break-spaces`'s opportunity after every
/// space: byte offsets past 0, the end included.
pub fn line_breaks(text: &str) -> Vec<usize> {
    let mut options = LineBreakOptions::default();
    options.strictness = Some(LineBreakStrictness::Normal);
    let rules = LineSegmenter::new_for_non_complex_scripts(options);
    let mut breaks: Vec<usize> = rules.segment_str(text).filter(|&at| at > 0).collect();
    breaks.extend(text.match_indices(' ').map(|(at, _)| at + 1));
    breaks.sort_unstable();
    breaks.dedup();
    breaks
}

/// The grapheme cluster boundaries of `text` past 0: where `overflow-wrap:
/// anywhere` (`word-break: break-word`) breaks a word no line holds.
pub fn graphemes(text: &str) -> Vec<usize> {
    GraphemeClusterSegmenter::new()
        .segment_str(text)
        .filter(|&at| at > 0)
        .collect()
}

/// `normalizeText`: tabs as eight spaces, every newline as `\n`.
fn normalize(text: &str) -> String {
    text.replace('\t', "        ")
        .replace("\r\n", "\n")
        .replace('\r', "\n")
}

/// `parseTokens`: words split at spaces and after hyphens.
fn tokens(line: &str) -> Vec<String> {
    let parts: Vec<&str> = line.split('-').collect();
    let last = parts.len() - 1;
    let joined: Vec<String> = parts
        .iter()
        .enumerate()
        .map(|(i, part)| {
            if i < last {
                format!("{part}-")
            } else {
                (*part).to_owned()
            }
        })
        .collect();
    joined.join(" ").split(' ').map(str::to_owned).collect()
}

/// JS `String.prototype.trim`.
fn js_trim(text: &str) -> &str {
    text.trim_matches(|c: char| {
        matches!(
            c,
            '\t' | '\n' | '\x0B' | '\x0C' | '\r' | ' ' | '\u{A0}' | '\u{1680}' | '\u{2000}'
                ..='\u{200A}'
                    | '\u{2028}'
                    | '\u{2029}'
                    | '\u{202F}'
                    | '\u{205F}'
                    | '\u{3000}'
                    | '\u{FEFF}'
        )
    })
}

/// Unicode's default ignorable code points, which shaping hides rather
/// than drawing from a face.
pub(crate) fn default_ignorable(c: char) -> bool {
    matches!(c,
        '\u{AD}' | '\u{34F}' | '\u{61C}' | '\u{115F}'..='\u{1160}' | '\u{17B4}'..='\u{17B5}'
        | '\u{180B}'..='\u{180F}' | '\u{200B}'..='\u{200F}' | '\u{202A}'..='\u{202E}'
        | '\u{2060}'..='\u{206F}' | '\u{3164}' | '\u{FE00}'..='\u{FE0F}' | '\u{FEFF}'
        | '\u{FFA0}' | '\u{1BCA0}'..='\u{1BCA3}' | '\u{1D173}'..='\u{1D17A}'
        | '\u{E0000}'..='\u{E0FFF}')
}

/// A text's lines as `deltaInsertsToChunks` splits its runs: each line the
/// runs' pieces on it, empty pieces dropped.
pub fn chunks(runs: &[String]) -> Vec<Vec<String>> {
    if runs.is_empty() {
        return vec![Vec::new()];
    }
    // Pieces, with None for each `\n`.
    let mut pieces: Vec<Option<String>> = Vec::new();
    for run in runs {
        let mut rest = run.as_str();
        while !rest.is_empty() {
            match rest.find('\n') {
                None => {
                    pieces.push(Some(rest.to_owned()));
                    break;
                }
                Some(at) => {
                    if at > 0 {
                        pieces.push(Some(rest[..at].to_owned()));
                    }
                    pieces.push(None);
                    rest = &rest[at + 1..];
                }
            }
        }
    }
    let mut lines = Vec::new();
    let mut start = 0;
    for (i, piece) in pieces.iter().enumerate() {
        if piece.is_none() {
            lines.push(pieces[start..i].iter().flatten().cloned().collect());
            start = i + 1;
        } else if i == pieces.len() - 1 {
            lines.push(pieces[start..].iter().flatten().cloned().collect());
        }
    }
    if matches!(pieces.last(), Some(None)) {
        lines.push(Vec::new());
    }
    lines
}

/// `wrapTextDeltas` then `deltaInsertsToChunks`: each run wrapped on its own.
pub fn wrapped_lines(
    font: &Font,
    runs: &[String],
    width: f64,
) -> Result<Vec<Vec<String>>, Refusal> {
    let wrapped = runs
        .iter()
        .map(|run| font.wrap(run, width))
        .collect::<Result<Vec<_>, _>>()?;
    Ok(chunks(&wrapped))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chunks_split_as_blocksuite_splits() {
        let runs = |texts: &[&str]| texts.iter().map(|t| (*t).to_owned()).collect::<Vec<_>>();
        assert_eq!(chunks(&[]), vec![Vec::<String>::new()]);
        assert_eq!(
            chunks(&runs(&["a\nb"])),
            vec![vec!["a".to_owned()], vec!["b".to_owned()]]
        );
        assert_eq!(
            chunks(&runs(&["a", "b\n"])),
            vec![vec!["a".to_owned(), "b".to_owned()], vec![]]
        );
        assert_eq!(chunks(&runs(&[""])), Vec::<Vec<String>>::new());
    }

    #[test]
    fn tokens_break_after_hyphens() {
        assert_eq!(tokens("non-profit org"), vec!["non-", "profit", "org"]);
    }

    #[test]
    fn wraps_words_then_characters() {
        let fonts = Fonts::load().unwrap();
        let font = Font::new(&fonts, "blocksuite:surface:Inter", "400", false, 16.0).unwrap();
        let word = font.width("alpha").unwrap();
        let two = font.width("alpha beta").unwrap();
        assert!(word > 0.0 && two > word);
        assert_eq!(font.wrap("alpha beta", two + 1.0).unwrap(), "alpha beta");
        assert_eq!(font.wrap("alpha beta", word + 2.0).unwrap(), "alpha\nbeta");
        let broken = font.wrap("abcdefghij", word).unwrap();
        assert!(broken.contains('\n') && broken.replace('\n', "") == "abcdefghij");
    }

    /// The pieces Chrome's lines hold at 1px wide (`line-break: auto`): no
    /// break before closing punctuation or 々, nor after an opening bracket;
    /// one before small kana and ー; spaces each end a piece.
    #[test]
    fn note_lines_break_as_chrome_around_cjk_punctuation() {
        let pieces = |text: &str| {
            let mut start = 0;
            line_breaks(text)
                .into_iter()
                .map(|end| {
                    let piece = &text[start..end];
                    start = end;
                    piece.to_owned()
                })
                .collect::<Vec<_>>()
        };
        assert_eq!(
            pieces("中文，测试。下一句"),
            ["中", "文，", "测", "试。", "下", "一", "句"]
        );
        assert_eq!(
            pieces("「引用」です、ァィゥ々ーカ"),
            ["「引", "用」", "で", "す、", "ァ", "ィ", "ゥ々", "ー", "カ"]
        );
        assert_eq!(
            pieces("数字123と（括弧）。"),
            ["数", "字", "123", "と", "（括", "弧）。"]
        );
        assert_eq!(pieces("Hello，世界！Ok"), ["Hello，", "世", "界！", "Ok"]);
        assert_eq!(pieces("aaa  b"), ["aaa ", " ", "b"]);
    }

    /// A character the board face lacks draws in the next face of its
    /// chain that has it: Greek in Noto Sans's, Chinese in Noto Sans TC, an
    /// emoji sequence whole in Noto Color Emoji, one glyph. Right-to-left
    /// and complex scripts are refused, invisible characters kept.
    #[test]
    fn falls_back_along_the_chain() {
        let fonts = Fonts::load().unwrap();
        let font = Font::new(&fonts, "blocksuite:surface:Inter", "400", false, 16.0).unwrap();
        let (glyphs, width) = font
            .shape("a\u{3B1}\u{4E2D}\u{1F469}\u{200D}\u{1F4BB}")
            .unwrap();
        let link = |glyph: &PlacedGlyph| {
            font.chain
                .iter()
                .position(|face| face.id == glyph.face.id)
                .unwrap()
        };
        // Latin Extended, Math, Cyrillic, Greek, Fustat, TC, SC, JP, KR, emoji.
        assert_eq!(glyphs.iter().map(link).collect::<Vec<_>>(), [4, 3, 5, 9]);
        assert!(glyphs.iter().all(|glyph| glyph.id != 0));
        assert!(fonts.is_colour(glyphs[3].face.id));
        // The ideograph's em and the emoji's own advance.
        assert!(width > 16.0 * 2.0);
        assert_eq!(font.width("\u{5D0}"), Err(Refusal::Character('\u{5D0}')));
        assert_eq!(font.width("a\u{E01}"), Err(Refusal::Character('\u{E01}')));
        assert!(font.width("a\u{200B}b").is_ok());
    }

    /// Accented Latin a board face lacks draws in Noto Sans Latin Extended,
    /// declared beside it; a note's in Fustat's own Latin Extended file,
    /// as the app's stylesheet draws it.
    #[test]
    fn accented_latin_falls_back_to_latin_extended() {
        let fonts = Fonts::load().unwrap();
        let file = |family: &str, weight: &str| {
            let font = Font::new(&fonts, family, weight, false, 16.0).unwrap();
            let (glyphs, _) = font.shape("ał").unwrap();
            assert!(glyphs.iter().all(|glyph| glyph.id != 0));
            glyphs
                .iter()
                .map(|glyph| fonts.name(glyph.face.id))
                .collect::<Vec<_>>()
        };
        assert_eq!(
            file("blocksuite:surface:Lora", "600"),
            ["lora-600-normal.ttf", "noto-sans-latin-ext-600-normal.ttf"]
        );
        assert_eq!(
            file("Google Sans Flex Soft", "500"),
            [
                "gsf-soft-500-normal.ttf",
                "gsf-soft-latin-ext-500-normal.ttf"
            ]
        );
    }

    /// A text with no spaces wraps as BlockSuite breaks a word no line holds:
    /// character by character, so Chinese breaks between any two ideographs.
    #[test]
    fn cjk_wraps_by_character() {
        let fonts = Fonts::load().unwrap();
        let font = Font::new(&fonts, "blocksuite:surface:Inter", "400", false, 16.0).unwrap();
        let em = font.width("\u{4E2D}").unwrap();
        assert_eq!(em, 16.0);
        let wrapped = font.wrap("中文字体换行测试", em * 3.5).unwrap();
        assert_eq!(wrapped, "中文字\n体换行\n测试");
    }
}
