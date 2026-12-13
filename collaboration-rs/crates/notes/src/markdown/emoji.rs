//! remark-emoji 5 with its defaults (no padding, no emoticons, no ARIA
//! spans): each `:name:` shortcode node-emoji knows becomes its emoji, as
//! `mdast-util-find-and-replace` splits a text node: the pieces before,
//! between and after the matches become text nodes of their own. The names
//! are emojilib 2.4.0's (MIT), the table node-emoji 2.2.0 reads, generated
//! into [names] by `pnpm run gen:markdown-parity`.

#[path = "emoji_names.rs"]
#[rustfmt::skip]
mod names;

/// The emoji a shortcode's name stands for.
fn emoji(name: &str) -> Option<&'static str> {
    names::EMOJI
        .binary_search_by(|(known, _)| known.as_bytes().cmp(name.as_bytes()))
        .ok()
        .map(|at| names::EMOJI[at].1)
}

/// The shortcode at `at` (`/:\+1:|:-1:|:[\w-]+:/` anchored there, `\w`
/// ASCII): its name and length.
fn shortcode(text: &str, at: usize) -> Option<(&str, usize)> {
    let rest = text[at..].strip_prefix(':')?;
    if rest.starts_with("+1:") {
        return Some(("+1", 4));
    }
    let name_len = rest
        .bytes()
        .take_while(|b| b.is_ascii_alphanumeric() || *b == b'_' || *b == b'-')
        .count();
    (name_len > 0 && rest[name_len..].starts_with(':')).then(|| (&rest[..name_len], name_len + 2))
}

/// `text` as remark-emoji leaves it: one piece, or the pieces around and
/// between the emoji. A shortcode that names no emoji stays, and the search
/// goes on from the character after its colon (find-and-replace's
/// `lastIndex = position + 1`).
pub(super) fn split(text: &str) -> Vec<&str> {
    let mut pieces = Vec::new();
    let mut start = 0;
    let mut from = 0;
    while let Some(found) = text[from..].find(':') {
        let at = from + found;
        match shortcode(text, at).and_then(|(name, len)| Some((emoji(name)?, len))) {
            Some((emoji, len)) => {
                if start != at {
                    pieces.push(&text[start..at]);
                }
                pieces.push(emoji);
                start = at + len;
                from = start;
            }
            None => from = at + 1,
        }
    }
    if pieces.is_empty() {
        return vec![text];
    }
    if start < text.len() {
        pieces.push(&text[start..]);
    }
    pieces
}

#[cfg(test)]
mod tests {
    use super::split;

    #[test]
    fn shortcodes_split_the_text() {
        assert_eq!(split("a :smile: b"), ["a ", "😄", " b"]);
        assert_eq!(split(":+1::-1:"), ["👍", "👎"]);
        // Not an emoji: the search resumes after its first colon.
        assert_eq!(split(":foo:smile:"), [":foo", "😄"]);
        assert_eq!(
            split(":Smile: :no_such_emoji:"),
            [":Smile: :no_such_emoji:"]
        );
        assert_eq!(split("é:smile:é"), ["é", "😄", "é"]);
    }
}
