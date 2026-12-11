//! Colours as the board's light palette gives them (`getColorValue`,
//! `affine/shared/src/services/theme-service.ts`) and as a canvas reads the
//! string it gets (`fillStyle`). A colour the canvas would not read is
//! refused, where the canvas would keep its last colour.

use tiny_skia::Color;
use yrs::Any;

use crate::Refusal;
use crate::board::Value;

/// `resolveColor(color, 'light', fallback)` then the old CSS variable names
/// `getColorValue(…, real = true)` maps: the light value of a `{light, dark}`
/// pair, a `{normal}`'s, a string as it is; the fallback for none.
pub fn resolve(stored: Option<&Value>, fallback: &str) -> Result<Option<Color>, Refusal> {
    let text = |value: Option<&Any>| match value {
        Some(Any::String(text)) if !text.is_empty() => Some(text.to_string()),
        _ => None,
    };
    let value = match stored {
        Some(Value::Plain(Any::Map(map))) => {
            if map.contains_key("dark") && map.contains_key("light") {
                text(map.get("light"))
            } else {
                text(map.get("normal"))
            }
        }
        Some(Value::Plain(Any::String(colour))) if !colour.is_empty() => Some(colour.to_string()),
        None | Some(Value::Plain(Any::Undefined | Any::Null)) => None,
        Some(Value::Plain(Any::String(_))) => None,
        Some(other) => return Err(Refusal::Colour(format!("{other:?}"))),
    };
    let value = value.unwrap_or_else(|| fallback.to_owned());
    let value = if value.starts_with("--") {
        if value.ends_with("transparent") {
            "transparent".to_owned()
        } else {
            CSS_VARIABLES
                .iter()
                .find(|(name, _)| *name == value)
                .map(|(_, colour)| (*colour).to_owned())
                .ok_or_else(|| Refusal::Colour(value.clone()))?
        }
    } else {
        value
    };
    parse(&value)
}

/// A CSS colour as a canvas reads it: hex, `rgb()`/`rgba()`, a named colour or
/// `transparent`. None for a colour that paints nothing.
pub fn parse(text: &str) -> Result<Option<Color>, Refusal> {
    let refuse = || Refusal::Colour(text.to_owned());
    let lower = text.trim().to_ascii_lowercase();
    let [r, g, b, a] = if lower == "transparent" {
        [0.0, 0.0, 0.0, 0.0]
    } else if let Some(hex) = lower.strip_prefix('#') {
        hex_rgba(hex).ok_or_else(refuse)?
    } else if let Some(body) = lower
        .strip_prefix("rgba(")
        .or_else(|| lower.strip_prefix("rgb("))
        .and_then(|rest| rest.strip_suffix(')'))
    {
        rgb_function(body).ok_or_else(refuse)?
    } else {
        let [r, g, b] = NAMED
            .iter()
            .find(|(name, _)| *name == lower)
            .map(|(_, rgb)| *rgb)
            .ok_or_else(refuse)?;
        [f32::from(r), f32::from(g), f32::from(b), 1.0]
    };
    if a <= 0.0 {
        return Ok(None);
    }
    Ok(Color::from_rgba(r / 255.0, g / 255.0, b / 255.0, a))
}

fn hex_rgba(hex: &str) -> Option<[f32; 4]> {
    if !hex.chars().all(|c| c.is_ascii_hexdigit()) {
        return None;
    }
    let digit = |i: usize| {
        u8::from_str_radix(&hex[i..=i], 16)
            .ok()
            .map(|d| f32::from(d * 17))
    };
    let pair = |i: usize| u8::from_str_radix(&hex[i..i + 2], 16).ok().map(f32::from);
    match hex.len() {
        3 => Some([digit(0)?, digit(1)?, digit(2)?, 1.0]),
        4 => Some([digit(0)?, digit(1)?, digit(2)?, digit(3)? / 255.0]),
        6 => Some([pair(0)?, pair(2)?, pair(4)?, 1.0]),
        8 => Some([pair(0)?, pair(2)?, pair(4)?, pair(6)? / 255.0]),
        _ => None,
    }
}

/// `rgb()`/`rgba()` with commas or spaces, an optional `/ alpha`, channels as
/// numbers or percentages.
fn rgb_function(body: &str) -> Option<[f32; 4]> {
    let (channels, alpha) = match body.split_once('/') {
        Some((channels, alpha)) => (channels, Some(alpha.trim())),
        None => (body, None),
    };
    let mut parts: Vec<&str> = channels
        .split(|c: char| c == ',' || c.is_whitespace())
        .filter(|part| !part.is_empty())
        .collect();
    let alpha = match (alpha, parts.len()) {
        (Some(alpha), 3) => Some(alpha),
        (None, 4) => parts.pop(),
        (None, 3) => None,
        _ => return None,
    };
    let channel = |part: &str| -> Option<f32> {
        let value = match part.strip_suffix('%') {
            Some(percent) => percent.parse::<f32>().ok()? * 2.55,
            None => part.parse::<f32>().ok()?,
        };
        value.is_finite().then(|| value.clamp(0.0, 255.0).round())
    };
    let alpha = match alpha {
        None => 1.0,
        Some(alpha) => {
            let value = match alpha.strip_suffix('%') {
                Some(percent) => percent.parse::<f32>().ok()? / 100.0,
                None => alpha.parse::<f32>().ok()?,
            };
            if !value.is_finite() {
                return None;
            }
            value.clamp(0.0, 1.0)
        }
    };
    Some([
        channel(parts[0])?,
        channel(parts[1])?,
        channel(parts[2])?,
        alpha,
    ])
}

/// AFFiNE's light CSS variables for the palettes, notes and highlights
/// (`combinedLightCssVariables` of @toeverything/theme 1.1.23), which old
/// boards stored as colours.
const CSS_VARIABLES: &[(&str, &str)] = &[
    ("--affine-note-background-black", "rgba(0, 0, 0, 1)"),
    ("--affine-note-background-blue", "rgba(205, 235, 255, 1)"),
    ("--affine-note-background-green", "rgba(201, 248, 193, 1)"),
    ("--affine-note-background-grey", "rgba(230, 230, 230, 1)"),
    ("--affine-note-background-magenta", "rgba(255, 218, 237, 1)"),
    ("--affine-note-background-orange", "rgba(255, 196, 143, 1)"),
    ("--affine-note-background-purple", "rgba(221, 214, 254, 1)"),
    ("--affine-note-background-red", "rgba(250, 182, 182, 1)"),
    ("--affine-note-background-teal", "rgba(199, 248, 242, 1)"),
    ("--affine-note-background-white", "rgba(255, 255, 255, 1)"),
    ("--affine-note-background-yellow", "rgba(253, 230, 138, 1)"),
    ("--affine-palette-line-black", "rgb(35, 35, 35)"),
    ("--affine-palette-line-blue", "rgb(79, 144, 255)"),
    ("--affine-palette-line-green", "rgb(124, 194, 112)"),
    ("--affine-palette-line-grey", "rgb(191, 192, 191)"),
    ("--affine-palette-line-magenta", "rgb(230, 96, 164)"),
    ("--affine-palette-line-navy", "rgb(59, 37, 204)"),
    ("--affine-palette-line-orange", "rgb(255, 175, 56)"),
    ("--affine-palette-line-purple", "rgb(110, 82, 223)"),
    ("--affine-palette-line-red", "rgb(237, 63, 63)"),
    ("--affine-palette-line-tangerine", "rgb(250, 124, 69)"),
    ("--affine-palette-line-teal", "rgb(122, 226, 213)"),
    ("--affine-palette-line-white", "rgb(255, 255, 255)"),
    ("--affine-palette-line-yellow", "rgb(255, 211, 56)"),
    ("--affine-palette-shape-black", "rgb(35, 35, 35)"),
    ("--affine-palette-shape-blue", "rgb(184, 227, 255)"),
    ("--affine-palette-shape-green", "rgb(157, 209, 148)"),
    ("--affine-palette-shape-grey", "rgb(216, 217, 216)"),
    ("--affine-palette-shape-magenta", "rgb(237, 140, 189)"),
    ("--affine-palette-shape-navy", "rgb(122, 149, 246)"),
    ("--affine-palette-shape-orange", "rgb(255, 196, 107)"),
    ("--affine-palette-shape-purple", "rgb(147, 126, 231)"),
    ("--affine-palette-shape-red", "rgb(241, 111, 111)"),
    ("--affine-palette-shape-tangerine", "rgb(251, 161, 121)"),
    ("--affine-palette-shape-teal", "rgb(184, 242, 231)"),
    ("--affine-palette-shape-white", "rgb(255, 255, 255)"),
    ("--affine-palette-shape-yellow", "rgb(255, 223, 107)"),
    ("--affine-text-highlight-blue", "rgba(204, 226, 254, 1)"),
    (
        "--affine-text-highlight-foreground-blue",
        "rgba(33, 89, 211, 1)",
    ),
    (
        "--affine-text-highlight-foreground-green",
        "rgba(20, 147, 67, 1)",
    ),
    (
        "--affine-text-highlight-foreground-grey",
        "rgba(122, 122, 122, 1)",
    ),
    (
        "--affine-text-highlight-foreground-orange",
        "rgba(211, 79, 11, 1)",
    ),
    (
        "--affine-text-highlight-foreground-purple",
        "rgba(132, 46, 211, 1)",
    ),
    (
        "--affine-text-highlight-foreground-red",
        "rgba(198, 34, 34, 1)",
    ),
    (
        "--affine-text-highlight-foreground-teal",
        "rgba(7, 130, 160, 1)",
    ),
    (
        "--affine-text-highlight-foreground-yellow",
        "rgba(182, 124, 4, 1)",
    ),
    ("--affine-text-highlight-green", "rgba(225, 250, 177, 1)"),
    ("--affine-text-highlight-grey", "rgba(234, 236, 239, 1)"),
    ("--affine-text-highlight-orange", "rgba(254, 223, 187, 1)"),
    ("--affine-text-highlight-pink", "rgba(255, 206, 206, 1)"),
    ("--affine-text-highlight-purple", "rgba(237, 221, 255, 1)"),
    ("--affine-text-highlight-red", "rgba(254, 213, 213, 1)"),
    ("--affine-text-highlight-teal", "rgba(173, 248, 233, 1)"),
    ("--affine-text-highlight-yellow", "rgba(254, 243, 161, 1)"),
    ("--affine-v2-edgeless-alignment-edgeGuides", "#cc4187"),
    ("--affine-v2-edgeless-alignment-guides", "#8b5cf6"),
    ("--affine-v2-edgeless-frame-background-black", "#cdcdcd"),
    ("--affine-v2-edgeless-frame-background-blue", "#e6f5ff"),
    ("--affine-v2-edgeless-frame-background-green", "#f1fdf4"),
    ("--affine-v2-edgeless-frame-background-grey", "#f3f3f3"),
    ("--affine-v2-edgeless-frame-background-magenta", "#ffecf6"),
    ("--affine-v2-edgeless-frame-background-orange", "#ffebd5"),
    ("--affine-v2-edgeless-frame-background-purple", "#ede9ff"),
    ("--affine-v2-edgeless-frame-background-red", "#fce5e6"),
    ("--affine-v2-edgeless-frame-background-teal", "#e2fdf9"),
    ("--affine-v2-edgeless-frame-background-white", "#ffffff"),
    ("--affine-v2-edgeless-frame-background-yellow", "#fffbd5"),
    ("--affine-v2-edgeless-frame-border-active", "#1e96eb"),
    ("--affine-v2-edgeless-frame-border-default", "#0000002b"),
    ("--affine-v2-edgeless-frame-fontColor-font", "#000000f2"),
    (
        "--affine-v2-edgeless-group-background-background",
        "#ffffff",
    ),
    ("--affine-v2-edgeless-group-border-active", "#1e96eb"),
    ("--affine-v2-edgeless-group-border-borderHint", "#8fd1ff"),
    ("--affine-v2-edgeless-group-border-hover", "#1e96eb"),
    ("--affine-v2-edgeless-group-fontColor-active", "#1e96eb"),
    ("--affine-v2-edgeless-group-fontColor-default", "#00000085"),
    ("--affine-v2-edgeless-group-fontColor-hover", "#1e96eb"),
    ("--affine-v2-edgeless-group-fontColor-rename", "#000000"),
    ("--affine-v2-edgeless-line-black", "#000000"),
    ("--affine-v2-edgeless-line-blue", "#29a3fa"),
    ("--affine-v2-edgeless-line-green", "#3cbc36"),
    ("--affine-v2-edgeless-line-grey", "#929292"),
    ("--affine-v2-edgeless-line-magenta", "#e660a4"),
    ("--affine-v2-edgeless-line-orange", "#ff8c38"),
    ("--affine-v2-edgeless-line-purple", "#6e52df"),
    ("--affine-v2-edgeless-line-red", "#e11e41"),
    ("--affine-v2-edgeless-line-teal", "#5cc7ba"),
    ("--affine-v2-edgeless-line-white", "#ffffff"),
    ("--affine-v2-edgeless-line-yellow", "#facc15"),
    ("--affine-v2-edgeless-lock-locked", "#92929285"),
    ("--affine-v2-edgeless-mindMap-line", "#000000"),
    ("--affine-v2-edgeless-note-black", "#b3b3b3"),
    ("--affine-v2-edgeless-note-blue", "#ceecff"),
    ("--affine-v2-edgeless-note-green", "#c9f8c1"),
    ("--affine-v2-edgeless-note-grey", "#e6e6e6"),
    ("--affine-v2-edgeless-note-magenta", "#ffdaed"),
    ("--affine-v2-edgeless-note-orange", "#ffc58f"),
    ("--affine-v2-edgeless-note-purple", "#ddd6fe"),
    ("--affine-v2-edgeless-note-red", "#fbb7b7"),
    ("--affine-v2-edgeless-note-teal", "#c7f8f2"),
    ("--affine-v2-edgeless-note-white", "#ffffff"),
    ("--affine-v2-edgeless-note-yellow", "#fde68a"),
    ("--affine-v2-edgeless-palette-black", "#000000"),
    ("--affine-v2-edgeless-palette-heavy-blue", "#1c70a5"),
    ("--affine-v2-edgeless-palette-heavy-green", "#447756"),
    ("--affine-v2-edgeless-palette-heavy-magenta", "#941555"),
    ("--affine-v2-edgeless-palette-heavy-orange", "#b55309"),
    ("--affine-v2-edgeless-palette-heavy-purple", "#5a21b6"),
    ("--affine-v2-edgeless-palette-heavy-red", "#761717"),
    ("--affine-v2-edgeless-palette-heavy-yellow", "#ac7400"),
    ("--affine-v2-edgeless-palette-light-blueLight", "#e6f5ff"),
    ("--affine-v2-edgeless-palette-light-greenLight", "#f1fdf4"),
    ("--affine-v2-edgeless-palette-light-greyLight", "#e6e6e6"),
    ("--affine-v2-edgeless-palette-light-magentaLight", "#ffecf6"),
    ("--affine-v2-edgeless-palette-light-orangeLight", "#ffebd5"),
    ("--affine-v2-edgeless-palette-light-purpleLight", "#ede9ff"),
    ("--affine-v2-edgeless-palette-light-redLight", "#fce5e6"),
    ("--affine-v2-edgeless-palette-light-yellowLight", "#fffbd5"),
    ("--affine-v2-edgeless-palette-medium-blueMedium", "#84cfff"),
    ("--affine-v2-edgeless-palette-medium-greenMedium", "#3cbc36"),
    ("--affine-v2-edgeless-palette-medium-greyMedium", "#929292"),
    (
        "--affine-v2-edgeless-palette-medium-magentaMedium",
        "#e96cab",
    ),
    (
        "--affine-v2-edgeless-palette-medium-orangeMedium",
        "#ff8c38",
    ),
    (
        "--affine-v2-edgeless-palette-medium-purpleMedium",
        "#6e52df",
    ),
    ("--affine-v2-edgeless-palette-medium-redMedium", "#fb7081"),
    (
        "--affine-v2-edgeless-palette-medium-yellowMedium",
        "#fcd34d",
    ),
    ("--affine-v2-edgeless-palette-white", "#ffffff"),
    (
        "--affine-v2-edgeless-selection-selectionMarqueeBackground",
        "#1e96eb14",
    ),
    (
        "--affine-v2-edgeless-selection-selectionMarqueeBorder",
        "#1e96eb",
    ),
    ("--affine-v2-edgeless-shape-black", "#000000"),
    ("--affine-v2-edgeless-shape-blue", "#9fd9ff"),
    ("--affine-v2-edgeless-shape-green", "#9bda91"),
    ("--affine-v2-edgeless-shape-grey", "#cdcdcd"),
    ("--affine-v2-edgeless-shape-magenta", "#ffc0e0"),
    ("--affine-v2-edgeless-shape-orange", "#ffae63"),
    ("--affine-v2-edgeless-shape-purple", "#d7cdff"),
    ("--affine-v2-edgeless-shape-red", "#fecdd1"),
    ("--affine-v2-edgeless-shape-teal", "#8be7dc"),
    ("--affine-v2-edgeless-shape-white", "#ffffff"),
    ("--affine-v2-edgeless-shape-yellow", "#fde047"),
    ("--affine-v2-edgelessToolbar-highlightPen-body", "#fafafa"),
    (
        "--affine-v2-edgelessToolbar-highlightPen-body1Linear1-1",
        "#00000000",
    ),
    (
        "--affine-v2-edgelessToolbar-highlightPen-body1Linear1-2",
        "#00000000",
    ),
    (
        "--affine-v2-edgelessToolbar-highlightPen-body1Linear1-3",
        "#000000",
    ),
    (
        "--affine-v2-edgelessToolbar-highlightPen-body1Linear2-1",
        "#ffffff00",
    ),
    (
        "--affine-v2-edgelessToolbar-highlightPen-body1Linear2-2",
        "#ffffff00",
    ),
    (
        "--affine-v2-edgelessToolbar-highlightPen-body1Linear2-3",
        "#ffffff00",
    ),
    (
        "--affine-v2-edgelessToolbar-highlightPen-body1Linear2-4",
        "#ffffff00",
    ),
    ("--affine-v2-edgelessToolbar-highlightPen-body2", "#f3f3f3"),
    (
        "--affine-v2-edgelessToolbar-highlightPen-body2Linear1-1",
        "#00000000",
    ),
    (
        "--affine-v2-edgelessToolbar-highlightPen-body2Linear1-2",
        "#00000000",
    ),
    (
        "--affine-v2-edgelessToolbar-highlightPen-body2Linear1-3",
        "#000000",
    ),
    (
        "--affine-v2-edgelessToolbar-highlightPen-body2Linear2-1",
        "#00000000",
    ),
    (
        "--affine-v2-edgelessToolbar-highlightPen-body2Linear2-2",
        "#00000000",
    ),
    (
        "--affine-v2-edgelessToolbar-highlightPen-body2Linear2-3",
        "#00000000",
    ),
    (
        "--affine-v2-edgelessToolbar-highlightPen-body2Linear2-4",
        "#00000000",
    ),
    (
        "--affine-v2-edgelessToolbar-highlightPen-body2Linear2-5",
        "#00000000",
    ),
    (
        "--affine-v2-edgelessToolbar-highlightPen-bodyColorLinear-1",
        "#00000000",
    ),
    (
        "--affine-v2-edgelessToolbar-highlightPen-bodyColorLinear-2",
        "#000000fc",
    ),
    (
        "--affine-v2-edgelessToolbar-highlightPen-bodyColorLinear-3",
        "#000000c4",
    ),
    ("--affine-v2-edgelessToolbar-media-whiteVector", "#ffffff8f"),
    ("--affine-v2-edgelessToolbar-note-background", "#ffffff"),
    ("--affine-v2-edgelessToolbar-note-textColor", "#0000001a"),
    ("--affine-v2-edgelessToolbar-others-background", "#ffffff1f"),
    (
        "--affine-v2-edgelessToolbar-others-highlightLinearEnd",
        "#ffffff",
    ),
    (
        "--affine-v2-edgelessToolbar-others-highlightLinearStart",
        "#ffffff00",
    ),
    (
        "--affine-v2-edgelessToolbar-others-linearCenter",
        "#000000c4",
    ),
    ("--affine-v2-edgelessToolbar-others-linearEnd", "#0000001f"),
    (
        "--affine-v2-edgelessToolbar-others-linearStart",
        "#ffffff1f",
    ),
    (
        "--affine-v2-edgelessToolbar-penEraser-eraserBlue-1",
        "#173654",
    ),
    (
        "--affine-v2-edgelessToolbar-penEraser-eraserBlue-2",
        "#effaff",
    ),
    (
        "--affine-v2-edgelessToolbar-penEraser-eraserBlue-3",
        "#1e96eb",
    ),
    (
        "--affine-v2-edgelessToolbar-penEraser-eraserBodyFill",
        "#f1f1f1",
    ),
    (
        "--affine-v2-edgelessToolbar-penEraser-eraserBodyHighlight",
        "#ffffff8f",
    ),
    (
        "--affine-v2-edgelessToolbar-penEraser-eraserBodyShade2",
        "#00000033",
    ),
    (
        "--affine-v2-edgelessToolbar-penEraser-eraserBodyShade3",
        "#ffffff",
    ),
    (
        "--affine-v2-edgelessToolbar-penEraser-eraserBorder",
        "#e7e7e7",
    ),
    (
        "--affine-v2-edgelessToolbar-penEraser-eraserBorder2",
        "#e3e2e4",
    ),
    (
        "--affine-v2-edgelessToolbar-penEraser-eraserClothHighlight",
        "#ffffff1c",
    ),
    (
        "--affine-v2-edgelessToolbar-penEraser-eraserClothShade2",
        "#0f0f0f",
    ),
    (
        "--affine-v2-edgelessToolbar-penEraser-eraserClothShade3",
        "#ffffff17",
    ),
    (
        "--affine-v2-edgelessToolbar-penEraser-eraserShadow",
        "#00000040",
    ),
    (
        "--affine-v2-edgelessToolbar-penEraser-penBackground",
        "#fafafa",
    ),
    (
        "--affine-v2-edgelessToolbar-penEraser-penBodyShade-1",
        "#00000033",
    ),
    (
        "--affine-v2-edgelessToolbar-penEraser-penBodyShade-2",
        "#0000001a",
    ),
    (
        "--affine-v2-edgelessToolbar-penEraser-penBodyShade-3",
        "#00000003",
    ),
    (
        "--affine-v2-edgelessToolbar-penEraser-penBodyShade-4",
        "#ffffff14",
    ),
    (
        "--affine-v2-edgelessToolbar-penEraser-penInlineShadow",
        "#ffffff00",
    ),
];

/// CSS's named colours (the `color-name` package).
const NAMED: &[(&str, [u8; 3])] = &[
    ("aliceblue", [240, 248, 255]),
    ("antiquewhite", [250, 235, 215]),
    ("aqua", [0, 255, 255]),
    ("aquamarine", [127, 255, 212]),
    ("azure", [240, 255, 255]),
    ("beige", [245, 245, 220]),
    ("bisque", [255, 228, 196]),
    ("black", [0, 0, 0]),
    ("blanchedalmond", [255, 235, 205]),
    ("blue", [0, 0, 255]),
    ("blueviolet", [138, 43, 226]),
    ("brown", [165, 42, 42]),
    ("burlywood", [222, 184, 135]),
    ("cadetblue", [95, 158, 160]),
    ("chartreuse", [127, 255, 0]),
    ("chocolate", [210, 105, 30]),
    ("coral", [255, 127, 80]),
    ("cornflowerblue", [100, 149, 237]),
    ("cornsilk", [255, 248, 220]),
    ("crimson", [220, 20, 60]),
    ("cyan", [0, 255, 255]),
    ("darkblue", [0, 0, 139]),
    ("darkcyan", [0, 139, 139]),
    ("darkgoldenrod", [184, 134, 11]),
    ("darkgray", [169, 169, 169]),
    ("darkgreen", [0, 100, 0]),
    ("darkgrey", [169, 169, 169]),
    ("darkkhaki", [189, 183, 107]),
    ("darkmagenta", [139, 0, 139]),
    ("darkolivegreen", [85, 107, 47]),
    ("darkorange", [255, 140, 0]),
    ("darkorchid", [153, 50, 204]),
    ("darkred", [139, 0, 0]),
    ("darksalmon", [233, 150, 122]),
    ("darkseagreen", [143, 188, 143]),
    ("darkslateblue", [72, 61, 139]),
    ("darkslategray", [47, 79, 79]),
    ("darkslategrey", [47, 79, 79]),
    ("darkturquoise", [0, 206, 209]),
    ("darkviolet", [148, 0, 211]),
    ("deeppink", [255, 20, 147]),
    ("deepskyblue", [0, 191, 255]),
    ("dimgray", [105, 105, 105]),
    ("dimgrey", [105, 105, 105]),
    ("dodgerblue", [30, 144, 255]),
    ("firebrick", [178, 34, 34]),
    ("floralwhite", [255, 250, 240]),
    ("forestgreen", [34, 139, 34]),
    ("fuchsia", [255, 0, 255]),
    ("gainsboro", [220, 220, 220]),
    ("ghostwhite", [248, 248, 255]),
    ("gold", [255, 215, 0]),
    ("goldenrod", [218, 165, 32]),
    ("gray", [128, 128, 128]),
    ("green", [0, 128, 0]),
    ("greenyellow", [173, 255, 47]),
    ("grey", [128, 128, 128]),
    ("honeydew", [240, 255, 240]),
    ("hotpink", [255, 105, 180]),
    ("indianred", [205, 92, 92]),
    ("indigo", [75, 0, 130]),
    ("ivory", [255, 255, 240]),
    ("khaki", [240, 230, 140]),
    ("lavender", [230, 230, 250]),
    ("lavenderblush", [255, 240, 245]),
    ("lawngreen", [124, 252, 0]),
    ("lemonchiffon", [255, 250, 205]),
    ("lightblue", [173, 216, 230]),
    ("lightcoral", [240, 128, 128]),
    ("lightcyan", [224, 255, 255]),
    ("lightgoldenrodyellow", [250, 250, 210]),
    ("lightgray", [211, 211, 211]),
    ("lightgreen", [144, 238, 144]),
    ("lightgrey", [211, 211, 211]),
    ("lightpink", [255, 182, 193]),
    ("lightsalmon", [255, 160, 122]),
    ("lightseagreen", [32, 178, 170]),
    ("lightskyblue", [135, 206, 250]),
    ("lightslategray", [119, 136, 153]),
    ("lightslategrey", [119, 136, 153]),
    ("lightsteelblue", [176, 196, 222]),
    ("lightyellow", [255, 255, 224]),
    ("lime", [0, 255, 0]),
    ("limegreen", [50, 205, 50]),
    ("linen", [250, 240, 230]),
    ("magenta", [255, 0, 255]),
    ("maroon", [128, 0, 0]),
    ("mediumaquamarine", [102, 205, 170]),
    ("mediumblue", [0, 0, 205]),
    ("mediumorchid", [186, 85, 211]),
    ("mediumpurple", [147, 112, 219]),
    ("mediumseagreen", [60, 179, 113]),
    ("mediumslateblue", [123, 104, 238]),
    ("mediumspringgreen", [0, 250, 154]),
    ("mediumturquoise", [72, 209, 204]),
    ("mediumvioletred", [199, 21, 133]),
    ("midnightblue", [25, 25, 112]),
    ("mintcream", [245, 255, 250]),
    ("mistyrose", [255, 228, 225]),
    ("moccasin", [255, 228, 181]),
    ("navajowhite", [255, 222, 173]),
    ("navy", [0, 0, 128]),
    ("oldlace", [253, 245, 230]),
    ("olive", [128, 128, 0]),
    ("olivedrab", [107, 142, 35]),
    ("orange", [255, 165, 0]),
    ("orangered", [255, 69, 0]),
    ("orchid", [218, 112, 214]),
    ("palegoldenrod", [238, 232, 170]),
    ("palegreen", [152, 251, 152]),
    ("paleturquoise", [175, 238, 238]),
    ("palevioletred", [219, 112, 147]),
    ("papayawhip", [255, 239, 213]),
    ("peachpuff", [255, 218, 185]),
    ("peru", [205, 133, 63]),
    ("pink", [255, 192, 203]),
    ("plum", [221, 160, 221]),
    ("powderblue", [176, 224, 230]),
    ("purple", [128, 0, 128]),
    ("rebeccapurple", [102, 51, 153]),
    ("red", [255, 0, 0]),
    ("rosybrown", [188, 143, 143]),
    ("royalblue", [65, 105, 225]),
    ("saddlebrown", [139, 69, 19]),
    ("salmon", [250, 128, 114]),
    ("sandybrown", [244, 164, 96]),
    ("seagreen", [46, 139, 87]),
    ("seashell", [255, 245, 238]),
    ("sienna", [160, 82, 45]),
    ("silver", [192, 192, 192]),
    ("skyblue", [135, 206, 235]),
    ("slateblue", [106, 90, 205]),
    ("slategray", [112, 128, 144]),
    ("slategrey", [112, 128, 144]),
    ("snow", [255, 250, 250]),
    ("springgreen", [0, 255, 127]),
    ("steelblue", [70, 130, 180]),
    ("tan", [210, 180, 140]),
    ("teal", [0, 128, 128]),
    ("thistle", [216, 191, 216]),
    ("tomato", [255, 99, 71]),
    ("turquoise", [64, 224, 208]),
    ("violet", [238, 130, 238]),
    ("wheat", [245, 222, 179]),
    ("white", [255, 255, 255]),
    ("whitesmoke", [245, 245, 245]),
    ("yellow", [255, 255, 0]),
    ("yellowgreen", [154, 205, 50]),
];

#[cfg(test)]
mod tests {
    use super::*;

    fn rgba(colour: Option<Color>) -> [u8; 4] {
        let colour = colour.expect("a colour that paints").to_color_u8();
        [colour.red(), colour.green(), colour.blue(), colour.alpha()]
    }

    #[test]
    fn the_light_side_of_a_pair_and_the_fallback() {
        let pair = Value::Plain(Any::from(std::collections::HashMap::from([
            ("dark".to_owned(), Any::from("#ffffff")),
            ("light".to_owned(), Any::from("#000000")),
        ])));
        assert_eq!(
            rgba(resolve(Some(&pair), "#fcd34d").unwrap()),
            [0, 0, 0, 255]
        );
        assert_eq!(rgba(resolve(None, "#fcd34d").unwrap()), [252, 211, 77, 255]);
    }

    #[test]
    fn css_forms_the_board_stores() {
        assert_eq!(rgba(parse("#84cfff4d").unwrap()), [132, 207, 255, 77]);
        assert_eq!(rgba(parse("#fff").unwrap()), [255, 255, 255, 255]);
        assert_eq!(
            rgba(parse("rgba(253, 230, 138, 1)").unwrap()),
            [253, 230, 138, 255]
        );
        assert_eq!(rgba(parse("rebeccapurple").unwrap()), [102, 51, 153, 255]);
        let var = Value::Plain(Any::from("--affine-palette-line-red"));
        assert_eq!(
            rgba(resolve(Some(&var), "#000").unwrap()),
            [237, 63, 63, 255]
        );
        assert_eq!(parse("transparent").unwrap(), None);
    }

    #[test]
    fn refuses_what_a_canvas_would_not_read() {
        assert_eq!(parse("#12345"), Err(Refusal::Colour("#12345".into())));
        assert!(parse("hsl(0, 100%, 50%)").is_err());
    }
}
