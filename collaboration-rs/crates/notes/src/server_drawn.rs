//! What a board the server may draw refuses, and the words of each refusal,
//! in collab's one table (Epo 2026-12-11, todo-canvas-picture-renderer.md
//! §12): a question's canvas or a drawn sample answer, never a student's
//! answer or a workspace canvas. Agents' writes and the question route
//! (`crates/server` `board_agent::server_drawn`, which adds the rules reading
//! a board) and the question validators (`questions::canvas_pictures`,
//! `items::quiz`) say them from here. The browser's twin is `serverDrawn.ts`,
//! Go's `boardcatalog`'s `drawn.go`.

use board_catalog::limits;

/// The most pictures such a board holds together, each a file
/// the server resolves when it draws (Epo 2026-12-10, P8; 2026-12-11).
pub const PICTURES_MAX: usize = limits::BOARD_IMAGES_MAX as usize;

/// The most bytes a picture on it may be.
pub const PICTURE_BYTES_MAX: usize = limits::BOARD_IMAGE_MAX as usize;

/// The most bytes its pictures' files total, each source file once
/// (Epo 2026-12-16).
pub const PICTURES_BYTES_MAX: usize = limits::BOARD_IMAGES_BYTES_MAX as usize;

/// The keys of an agent's record whose text the picture never draws, which
/// the character rule leaves: a group's `title` (a group draws nothing of its
/// own) and a canvas picture's `caption` (`picture::kinds::image` draws none;
/// a note's picture, among the note's `blocks`, draws its caption). Each is
/// one question-board kind's, so an edit naming one needs no kind. The
/// browser's twin is `serverDrawn.ts`'s `UNDRAWN`.
pub const UNDRAWN: [&str; 2] = ["title", "caption"];

// The size refusal says the limit in whole MiB.
const MIB: usize = 1 << 20;
const _: () = assert!(PICTURE_BYTES_MAX.is_multiple_of(MIB));
const _: () = assert!(PICTURES_BYTES_MAX.is_multiple_of(MIB));

/// Why a board the server may draw refuses: the table of what each says.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Refused {
    /// A record type the question board holds none of, though the workspace
    /// canvas does.
    Kind(String),
    /// A character its picture cannot draw (`picture::refused`).
    Character(char),
    /// More than [PICTURES_MAX] pictures.
    Pictures,
    /// A picture past [PICTURE_BYTES_MAX].
    PictureBytes { id: String, bytes: usize },
    /// Pictures totalling more than [PICTURES_BYTES_MAX].
    PicturesBytes,
    /// A number of record `id` past what the editor makes (`picture::bounds`,
    /// the board catalog's `RANGES`) or past the overflow guard (its
    /// `NUMBER_MAX`, either way); Epo 2026-12-12, on every canvas an agent
    /// writes: `what` is `value`, the board takes `min` to `max`. Each number
    /// as JavaScript prints it.
    Number {
        id: String,
        what: String,
        value: String,
        min: String,
        max: String,
    },
    /// A formula of record `id` defining a command (`\def`, `\newcommand`,
    /// …), which KaTeX expands up to 500 times: on a board the server draws.
    Defines { id: String, command: String },
}

impl Refused {
    /// What an agent (or Go, for the route's own) reads.
    pub fn message(&self) -> String {
        match self {
            Refused::Kind(kind) => format!("a question's canvas holds no {kind}"),
            Refused::Character(c) => format!(
                "Capy can't draw {c} (U+{:04X}) on a canvas yet",
                u32::from(*c)
            ),
            Refused::Pictures => {
                format!("a question's canvas holds at most {PICTURES_MAX} pictures")
            }
            Refused::PictureBytes { id, bytes } => format!(
                "picture {id} is {bytes} bytes; a canvas picture is at most {} MiB: upload a smaller one",
                PICTURE_BYTES_MAX / MIB
            ),
            Refused::PicturesBytes => format!(
                "pictures on a drawing can total at most {} MiB",
                PICTURES_BYTES_MAX / MIB
            ),
            Refused::Number {
                id,
                what,
                value,
                min,
                max,
            } => format!(
                "{id}'s {what} is {value}; a canvas takes {min} to {max}, as the editor makes it"
            ),
            Refused::Defines { command, .. } => {
                format!("a formula defines a command ({command})")
            }
        }
    }
}

/// A board, or a canvas's `pictures`, holding `count` pictures.
pub fn pictures(count: usize) -> Result<(), Refused> {
    if count > PICTURES_MAX {
        Err(Refused::Pictures)
    } else {
        Ok(())
    }
}

/// Pictures whose files total `bytes`.
pub fn pictures_bytes(bytes: usize) -> Result<(), Refused> {
    if bytes > PICTURES_BYTES_MAX {
        Err(Refused::PicturesBytes)
    } else {
        Ok(())
    }
}

/// A picture `id` of `bytes`.
pub fn picture_bytes(id: &str, bytes: usize) -> Result<(), Refused> {
    if bytes > PICTURE_BYTES_MAX {
        Err(Refused::PictureBytes {
            id: id.to_owned(),
            bytes,
        })
    } else {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Each refusal in its words: the kind and character as before the
    /// table, the count and size as Epo worded them (2026-12-11).
    #[test]
    fn the_table_says_each_refusal() {
        assert_eq!(
            Refused::Kind("mindmap".into()).message(),
            "a question's canvas holds no mindmap"
        );
        assert_eq!(
            Refused::Character('\u{5E9}').message(),
            "Capy can't draw \u{5E9} (U+05E9) on a canvas yet"
        );
        assert_eq!(
            Refused::Pictures.message(),
            "a question's canvas holds at most 16 pictures"
        );
        assert_eq!(
            Refused::PictureBytes {
                id: "p".into(),
                bytes: 2_000_000
            }
            .message(),
            "picture p is 2000000 bytes; a canvas picture is at most 1 MiB: upload a smaller one"
        );
        assert_eq!(
            Refused::PicturesBytes.message(),
            "pictures on a drawing can total at most 10 MiB"
        );
        assert_eq!(
            Refused::Number {
                id: "s".into(),
                what: "strokeWidth".into(),
                value: "0.001".into(),
                min: "2".into(),
                max: "12".into(),
            }
            .message(),
            "s's strokeWidth is 0.001; a canvas takes 2 to 12, as the editor makes it"
        );
        assert_eq!(
            Refused::Defines {
                id: "f".into(),
                command: "\\def".into()
            }
            .message(),
            "a formula defines a command (\\def)"
        );
    }

    /// On a question's canvas `title` is a group's alone, which draws
    /// nothing of its own, and `caption` a picture's alone (the page's own
    /// title is no record).
    #[test]
    fn undrawn_keys_are_one_kind_each() {
        let question = |boards: &[&str]| boards.contains(&"question");
        let holding = |name: &str| -> Vec<&str> {
            let prop = format!("prop:{name}");
            let elements = board_catalog::ELEMENTS
                .iter()
                .filter(|row| question(row.boards) && row.keys.iter().any(|key| key.name == name))
                .map(|row| row.kind);
            let blocks = board_catalog::BLOCKS
                .iter()
                .filter(|row| {
                    question(row.boards)
                        && !row.parents.is_empty()
                        && row.keys.iter().any(|key| key.name == prop)
                })
                .map(|row| row.flavour);
            elements.chain(blocks).collect()
        };
        assert_eq!(UNDRAWN, ["title", "caption"]);
        assert_eq!(holding("title"), ["group"]);
        assert_eq!(holding("caption"), ["affine:image"]);
        assert!(
            board_catalog::ELEMENTS
                .iter()
                .any(|row| row.kind == "group" && row.picture == "nothing")
        );
    }

    /// Count, per-file size and total size are independent bounds.
    #[test]
    fn picture_count_and_file_size() {
        assert_eq!(pictures_bytes(10 << 20), Ok(()));
        assert_eq!(pictures_bytes((10 << 20) + 1), Err(Refused::PicturesBytes));
        assert_eq!(pictures(16), Ok(()));
        assert_eq!(pictures(17), Err(Refused::Pictures));
        assert_eq!(picture_bytes("p", 1 << 20), Ok(()));
        assert_eq!(
            picture_bytes("p", (1 << 20) + 1),
            Err(Refused::PictureBytes {
                id: "p".into(),
                bytes: (1 << 20) + 1
            })
        );
    }
}
