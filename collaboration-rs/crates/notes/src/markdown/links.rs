//! Images and links in agent markdown. [agent_images] is `agentImages`
//! (`markdownConvert.ts`): a note holds asset images only (Epo 2026-10-10),
//! so `![caption](figure:<id>)` and `![caption](asset:<id>)` keep their
//! reference as the asset id and any other image becomes a link. [sanitize]
//! is `sanitizeLinks` (`markdownImport.ts`): each link's URL trimmed, encoded
//! as `encodeUrlIfNeeded` does and cleared unless `@platejs/link`'s
//! `validateUrl` takes it (the link plugin's defaults: `isUrl`, and the http,
//! https, mailto and tel schemes).

use serde_json::Value;

use super::rules::{element, empty_leaf, is_text, kind, object};
use crate::questions::{js_trim, js_whitespace};

/// The width a figure titled "small" takes (Epo 2026-10-25).
const SMALL_FIGURE_WIDTH: &str = "50%";
const ALLOWED_SCHEMES: [&str; 4] = ["http", "https", "mailto", "tel"];

fn word(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}

/// `/^(figure|asset):[\w-]+$/`.
fn image_ref(url: &str) -> bool {
    let rest = url
        .strip_prefix("figure:")
        .or_else(|| url.strip_prefix("asset:"));
    rest.is_some_and(|rest| !rest.is_empty() && rest.chars().all(|c| word(c) || c == '-'))
}

/// `agentImages`: every image, at any depth.
pub(super) fn agent_images(nodes: Vec<Value>) -> Vec<Value> {
    nodes.into_iter().map(agent_image).collect()
}

fn agent_image(node: Value) -> Value {
    let Value::Object(mut node) = node else {
        return node;
    };
    if node.contains_key("text") {
        return Value::Object(node);
    }
    if node.get("type").and_then(Value::as_str) != Some("img") {
        if let Some(Value::Array(children)) = node.get_mut("children") {
            let walked = agent_images(std::mem::take(children));
            *children = walked;
        }
        return Value::Object(node);
    }
    let url = node
        .get("url")
        .and_then(Value::as_str)
        .map_or("", js_trim)
        .to_owned();
    let caption = match node.get("caption") {
        Some(Value::Array(caption)) => caption.clone(),
        _ => Vec::new(),
    };
    if image_ref(&url) {
        let mut image = vec![
            ("assetId", url.into()),
            ("caption", Value::Array(caption)),
            ("children", Value::Array(vec![empty_leaf()])),
            ("type", "img".into()),
        ];
        if node.get("title").and_then(Value::as_str) == Some("small") {
            image.push(("width", SMALL_FIGURE_WIDTH.into()));
        }
        return object(image);
    }
    // `String(leaf.text ?? '')`.
    let label: String = caption
        .iter()
        .map(|leaf| match leaf.get("text") {
            None | Some(Value::Null) => String::new(),
            Some(Value::String(text)) => text.clone(),
            Some(other) => other.to_string(),
        })
        .collect();
    let text = if label.is_empty() { url.clone() } else { label };
    let link = object(vec![
        (
            "children",
            Value::Array(vec![object(vec![("text", text.into())])]),
        ),
        ("type", "a".into()),
        ("url", url.into()),
    ]);
    element(vec![link], "p")
}

/// `sanitizeLinks`: each link's URL kept only when the link plugin takes it.
pub(super) fn sanitize(node: &mut Value) {
    if is_text(node) && !node.get("children").is_some_and(Value::is_array) {
        return;
    }
    if let Some(Value::Array(children)) = node.get_mut("children") {
        children.iter_mut().for_each(sanitize);
    }
    if kind(node) != Some("a") {
        return;
    }
    let url = match node.get("url") {
        Some(Value::String(url)) => encode_url_if_needed(js_trim(url)),
        _ => String::new(),
    };
    let kept = if !url.is_empty() && validate_url(&url) {
        url
    } else {
        String::new()
    };
    if let Value::Object(link) = node {
        link.insert("url".into(), kept.into());
    }
}

/// `encodeUrlIfNeeded`: a URL holding a `%` is kept (it decodes to
/// something else, or does not decode), any other goes through `encodeURI`.
fn encode_url_if_needed(url: &str) -> String {
    if url.contains('%') {
        return url.to_owned();
    }
    let mut out = String::with_capacity(url.len());
    for c in url.chars() {
        if c.is_ascii_alphanumeric() || ";,/?:@&=+$-_.!~*'()#".contains(c) {
            out.push(c);
        } else {
            let mut bytes = [0; 4];
            for byte in c.encode_utf8(&mut bytes).bytes() {
                out.push_str(&format!("%{byte:02X}"));
            }
        }
    }
    out
}

/// `validateUrl` with the link plugin's options.
fn validate_url(url: &str) -> bool {
    if url.starts_with('/') && !url.starts_with("//") {
        return true;
    }
    if let Some(hashes) = url.strip_prefix('#') {
        // `/^#{1,6}\s+/`: a markdown heading, not an anchor.
        let more = hashes.len() - hashes.trim_start_matches('#').len();
        let rest = &hashes[more..];
        return !(more < 6 && rest.starts_with(js_whitespace));
    }
    // `isUrl`, then `sanitizeUrl` (which takes a `//` URL as it is).
    is_url(url)
        && (url.starts_with('/')
            || url::Url::parse(url).is_ok_and(|parsed| ALLOWED_SCHEMES.contains(&parsed.scheme())))
}

fn no_whitespace(text: &str) -> bool {
    !text.contains(js_whitespace)
}

/// `isUrl` (`@udecode/utils`): `^(?:\w+:)?//(\S+)$` or `mailto:([^?\\]+)`,
/// a WHATWG URL, and what follows the protocol a host-like string.
fn is_url(url: &str) -> bool {
    let general = {
        let scheme = url.chars().take_while(|c| word(*c)).count();
        let after = if scheme > 0 && url[scheme..].starts_with("://") {
            Some(&url[scheme + 3..])
        } else {
            url.strip_prefix("//")
        };
        after.filter(|rest| !rest.is_empty() && no_whitespace(rest))
    };
    let email = || {
        url.match_indices("mailto:").find_map(|(at, found)| {
            let rest = &url[at + found.len()..];
            let end = rest.find(['?', '\\']).unwrap_or(rest.len());
            (end > 0).then(|| &rest[..end])
        })
    };
    let Some(after) = general.or_else(email) else {
        return false;
    };
    url::Url::parse(url).is_ok() && (localhost(after) || host_like(after))
}

/// `/^localhost[\d:?]*(?:[^\d:?]\S*)?$/`.
fn localhost(text: &str) -> bool {
    let Some(rest) = text.strip_prefix("localhost") else {
        return false;
    };
    let rest = rest.trim_start_matches(|c: char| c.is_ascii_digit() || c == ':' || c == '?');
    let mut chars = rest.chars();
    chars.next();
    no_whitespace(chars.as_str())
}

/// `/^[^\s.]+\.\S{2,}$/`, `\S{2,}` counting UTF-16 units.
fn host_like(text: &str) -> bool {
    let Some(dot) = text.find('.') else {
        return false;
    };
    let (name, rest) = (&text[..dot], &text[dot + 1..]);
    !name.is_empty()
        && no_whitespace(name)
        && no_whitespace(rest)
        && rest.encode_utf16().count() >= 2
}

#[cfg(test)]
mod tests {
    use super::{encode_url_if_needed, validate_url};

    #[test]
    fn urls_validate_as_the_link_plugin_validates_them() {
        for (url, valid) in [
            ("https://example.com", true),
            ("HTTPS://EXAMPLE.COM", true),
            ("mailto:a@b.co", true),
            ("tel:+15550100", false),
            ("/notes/a", true),
            ("//cdn.example/x", false),
            ("#section", true),
            ("# heading", false),
            ("javascript:alert(1)", false),
            ("ftp://x.test/f", false),
            ("http://localhost:3000/x", true),
            ("https://intranet", false),
        ] {
            assert_eq!(validate_url(url), valid, "{url}");
        }
        assert_eq!(encode_url_if_needed("/a b/é"), "/a%20b/%C3%A9");
        assert_eq!(encode_url_if_needed("/a%20b c"), "/a%20b c");
    }
}
