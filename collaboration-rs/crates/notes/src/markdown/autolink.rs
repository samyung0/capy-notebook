//! `mdast-util-gfm-autolink-literal`'s transform (2.0.1): after the parse,
//! URLs and emails left in text outside links become links, as remark-gfm
//! finds them (`findAndReplace` with its two patterns, one pass each). The
//! parse links most literals itself; this catches the rest, such as a URL
//! written with an escape (`https\://a.b`) or inside brackets that formed no
//! link (`[www.a.b]`).
//!
//! The patterns are scanned by hand (they need lookaround), with remark's
//! semantics: a refused match retries one character on. A refusal that every
//! later start in the same run would repeat skips the run, so the scan stays
//! linear where the regex was not.

use std::sync::OnceLock;

use markdown::mdast::{Link, Node, Text};
use regex::Regex;

pub(super) fn transform(tree: &mut Node) {
    replace(tree, urls);
    replace(tree, emails);
}

/// One `findAndReplace` pass: every text node outside links, in order; the
/// nodes a replacement makes are not visited again in the same pass.
fn replace(node: &mut Node, find: fn(&str) -> Option<Vec<Node>>) {
    if matches!(node, Node::Link(_) | Node::LinkReference(_)) {
        return;
    }
    let Some(children) = node.children_mut() else {
        return;
    };
    if !children.iter().any(|child| matches!(child, Node::Text(_))) {
        children.iter_mut().for_each(|child| replace(child, find));
        return;
    }
    let mut out = Vec::with_capacity(children.len());
    for mut child in std::mem::take(children) {
        match &child {
            Node::Text(text) => match find(&text.value) {
                Some(parts) => out.extend(parts),
                None => out.push(child),
            },
            _ => {
                replace(&mut child, find);
                out.push(child);
            }
        }
    }
    *children = out;
}

fn text(value: &str) -> Node {
    Node::Text(Text {
        value: value.into(),
        position: None,
    })
}

fn link(url: String, value: &str) -> Node {
    Node::Link(Link {
        children: vec![text(value)],
        position: None,
        url,
        title: None,
    })
}

/// JavaScript's `\s`.
fn js_space(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n' | '\u{b}' | '\u{c}' | '\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200a}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202f}'
                | '\u{205f}'
                | '\u{3000}'
                | '\u{feff}'
    )
}

/// micromark's `unicodePunctuation`: `\p{P}` or `\p{S}`.
fn punctuation(c: char) -> bool {
    static PUNCTUATION: OnceLock<Regex> = OnceLock::new();
    let regex = PUNCTUATION.get_or_init(|| Regex::new(r"^[\p{P}\p{S}]$").expect("valid"));
    c.is_ascii_punctuation() || (!c.is_ascii() && regex.is_match(c.encode_utf8(&mut [0; 4])))
}

/// remark's `previous`: the match starts the text or follows whitespace or
/// punctuation (for an email, not `/`).
fn previous(value: &str, at: usize, email: bool) -> bool {
    match value[..at].chars().next_back() {
        None => true,
        Some(c) => (js_space(c) || punctuation(c)) && !(email && c == '/'),
    }
}

/// `[-.\w]` (ASCII `\w`).
fn domain_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_')
}

/// `(https?:\/\/|www(?=\.))`, case-insensitive: the protocol's length.
fn protocol(bytes: &[u8], at: usize) -> Option<usize> {
    let rest = &bytes[at..];
    let starts = |prefix: &str| {
        rest.len() >= prefix.len() && rest[..prefix.len()].eq_ignore_ascii_case(prefix.as_bytes())
    };
    if starts("https://") {
        Some(8)
    } else if starts("http://") {
        Some(7)
    } else if starts("www") && rest.get(3) == Some(&b'.') {
        Some(3)
    } else {
        None
    }
}

/// `isCorrectDomain`: neither of the last two labels holds `_` or lacks an
/// ASCII letter or digit.
fn correct_domain(domain: &str) -> bool {
    let parts: Vec<&str> = domain.split('.').collect();
    if parts.len() < 2 {
        return false;
    }
    let bad = |part: &str| {
        !part.is_empty() && (part.contains('_') || !part.bytes().any(|b| b.is_ascii_alphanumeric()))
    };
    !bad(parts[parts.len() - 1]) && !bad(parts[parts.len() - 2])
}

/// `splitUrl`: trailing punctuation leaves the URL, except closing
/// parentheses that balance opening ones.
fn split_url(url: &str) -> (&str, &str) {
    let trail = url.len()
        - url
            .bytes()
            .rev()
            .take_while(|b| b"!\"&'),.:;<>?]}".contains(b))
            .count();
    let mut end = trail;
    let opening = url[..end].matches('(').count();
    let mut closing = url[..end].matches(')').count();
    while opening > closing {
        let Some(paren) = url[end..].find(')') else {
            break;
        };
        end += paren + 1;
        closing += 1;
    }
    (&url[..end], &url[end..])
}

/// The URL pattern's replacements.
fn urls(value: &str) -> Option<Vec<Node>> {
    let bytes = value.as_bytes();
    let mut nodes = Vec::new();
    let mut emitted = 0;
    let mut at = 0;
    // `www.` starts before this repeat a refusal (see below).
    let mut refused_until = 0;
    while at < bytes.len() {
        let Some(protocol_len) = protocol(bytes, at) else {
            at += 1;
            continue;
        };
        if protocol_len == 3 && at < refused_until {
            at += 1;
            continue;
        }
        let domain_start = at + protocol_len;
        let domain_end = domain_start
            + bytes[domain_start..]
                .iter()
                .take_while(|&&b| domain_byte(b))
                .count();
        if domain_end == domain_start {
            at += 1;
            continue;
        }
        let end = domain_end
            + bytes[domain_end..]
                .iter()
                .take_while(|&&b| !matches!(b, b' ' | b'\t' | b'\r' | b'\n'))
                .count();
        if !previous(value, at, false) {
            at += 1;
            continue;
        }
        let www = bytes[at].eq_ignore_ascii_case(&b'w');
        let (protocol_text, domain) = if www {
            ("", &value[at..domain_end])
        } else {
            (&value[at..domain_start], &value[domain_start..domain_end])
        };
        let (url, trail) = split_url(&value[domain_end - domain.len()..end]);
        if !correct_domain(domain) || url.is_empty() {
            // Only `www.` can start inside the domain (`http://` holds a
            // colon), and it reaches the same last labels and trail.
            refused_until = domain_end;
            at += 1;
            continue;
        }
        if emitted != at {
            nodes.push(text(&value[emitted..at]));
        }
        let prefix = if www { "http://" } else { "" };
        nodes.push(link(
            format!("{prefix}{protocol_text}{url}"),
            &format!("{protocol_text}{url}"),
        ));
        if !trail.is_empty() {
            nodes.push(text(trail));
        }
        emitted = end;
        at = end;
    }
    if nodes.is_empty() {
        return None;
    }
    if emitted < value.len() {
        nodes.push(text(&value[emitted..]));
    }
    Some(nodes)
}

/// `[-.\w+]`.
fn atext_byte(b: u8) -> bool {
    domain_byte(b) || b == b'+'
}

/// `[-\w]`.
fn label_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_')
}

/// The email pattern's replacements: `(?<=^|\s|\p{P}|\p{S})([-.\w+]+)@`
/// `([-\w]+(?:\.[-\w]+)+)`.
fn emails(value: &str) -> Option<Vec<Node>> {
    let bytes = value.as_bytes();
    let mut nodes = Vec::new();
    let mut emitted = 0;
    let mut at = 0;
    // The end of the atext run `at` is in, once found.
    let mut run_end = 0;
    while at < bytes.len() {
        if !atext_byte(bytes[at]) {
            at += 1;
            continue;
        }
        if run_end <= at {
            run_end = at + bytes[at..].iter().take_while(|&&b| atext_byte(b)).count();
        }
        // The lookbehind; `previous` refuses `/` besides.
        let before = value[..at].chars().next_back();
        if before.is_some_and(|c| !js_space(c) && !punctuation(c)) {
            at += 1;
            continue;
        }
        let Some(label_end) = email_label(bytes, run_end) else {
            // No `@` and domain after this run: no start in it matches.
            at = run_end + 1;
            continue;
        };
        if before == Some('/') {
            at += 1;
            continue;
        }
        let label = &value[run_end + 1..label_end];
        if label.ends_with(|c: char| c == '-' || c == '_' || c.is_ascii_digit()) {
            at = run_end + 1;
            continue;
        }
        if emitted != at {
            nodes.push(text(&value[emitted..at]));
        }
        let address = &value[at..label_end];
        nodes.push(link(format!("mailto:{address}"), address));
        emitted = label_end;
        at = label_end;
    }
    if nodes.is_empty() {
        return None;
    }
    if emitted < value.len() {
        nodes.push(text(&value[emitted..]));
    }
    Some(nodes)
}

/// Where `@` at `at` and a domain of two labels or more end.
fn email_label(bytes: &[u8], at: usize) -> Option<usize> {
    if bytes.get(at) != Some(&b'@') {
        return None;
    }
    let label = |from: usize| bytes[from..].iter().take_while(|&&b| label_byte(b)).count();
    let first = label(at + 1);
    if first == 0 {
        return None;
    }
    let mut end = at + 1 + first;
    let mut groups = 0;
    while bytes.get(end) == Some(&b'.') {
        let next = label(end + 1);
        if next == 0 {
            break;
        }
        end += 1 + next;
        groups += 1;
    }
    (groups > 0).then_some(end)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parts(nodes: Option<Vec<Node>>) -> Vec<String> {
        nodes
            .unwrap_or_default()
            .iter()
            .map(|node| match node {
                Node::Text(text) => text.value.clone(),
                Node::Link(link) => format!("<{}>", link.url),
                _ => unreachable!(),
            })
            .collect()
    }

    #[test]
    fn urls_and_emails_split_as_remark_splits_them() {
        assert_eq!(
            parts(urls("[www.x.test] and https://a.b/c).")),
            [
                "[",
                "<http://www.x.test>",
                "]",
                " and ",
                "<https://a.b/c>",
                ")."
            ]
        );
        assert_eq!(
            parts(urls("(see https://a.b/(c))")),
            ["(see ", "<https://a.b/(c)>", ")"]
        );
        assert!(urls("wwww.x.test and xhttps://a.b").is_none());
        assert!(urls("www.a_b.c_d").is_none());
        assert_eq!(
            parts(urls("www.x_http://a.bc")),
            ["www.x_", "<http://a.bc>"]
        );
        assert_eq!(
            parts(emails("mailto:x@y.zz /a.b@c.de")),
            ["mailto:", "<mailto:x@y.zz>", " /a.", "<mailto:b@c.de>"]
        );
        assert!(emails("a@b.c1 and a@b").is_none());
    }

    #[test]
    fn refused_runs_are_skipped_whole() {
        let long = "www.".repeat(200_000) + "x_";
        let started = std::time::Instant::now();
        assert!(urls(&long).is_none());
        let long = "a.".repeat(200_000) + "a@b.c1";
        assert!(emails(&long).is_none());
        assert!(started.elapsed() < std::time::Duration::from_secs(1));
    }
}
