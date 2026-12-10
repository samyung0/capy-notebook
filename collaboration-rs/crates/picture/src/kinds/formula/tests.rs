//! The formula renderer against the browser: parity with the app's KaTeX
//! (plan §5a), the hostile corpus, the version pair and Chrome's positions.

use serde_json::Value;

use super::*;

fn fixture(name: &str) -> Value {
    let path = format!("{}/fixtures/katex/{name}", env!("CARGO_MANIFEST_DIR"));
    serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
}

/// What the app's KaTeX accepts (`null`) or refuses, katex-rs accepts and
/// refuses too (`results.json`, `pnpm run gen:katex-parity`). Only the
/// verdicts are compared: KaTeX counts error positions in UTF-16 units,
/// katex-rs in bytes.
#[test]
fn katex_rs_refuses_what_the_app_refuses() {
    let results = fixture("results.json");
    let mut differ = Vec::new();
    for set in ["formulas", "hostile"] {
        let corpus = fixture(&format!("{set}.json"));
        let corpus = corpus.as_array().unwrap();
        let verdicts = results[set].as_array().unwrap();
        assert_eq!(corpus.len(), verdicts.len(), "{set}.json and results.json");
        for (i, (entry, verdict)) in corpus.iter().zip(verdicts).enumerate() {
            let tex = entry["tex"].as_str().unwrap();
            let ours = tree(tex).err();
            if ours.is_some() != verdict.is_string() {
                differ.push(format!(
                    "{set}[{i}] {tex:?}: KaTeX {verdict}, katex-rs {ours:?}"
                ));
            }
        }
    }
    assert!(
        differ.is_empty(),
        "{} differ:\n{}",
        differ.len(),
        differ.join("\n")
    );
}

/// The app's KaTeX (pnpm-lock.yaml) and katex-rs (Cargo.lock) are a pair
/// katex-rs tracks: moving one without the other fails here (plan §5a).
#[test]
fn katex_and_katex_rs_move_together() {
    const PAIRS: [(&str, &str); 1] = [("0.19.1", "0.4.0")];
    let root = concat!(env!("CARGO_MANIFEST_DIR"), "/../../..");
    let pnpm = std::fs::read_to_string(format!("{root}/pnpm-lock.yaml")).unwrap();
    // Every importer's resolved katex, and every katex package.
    let mut lines = pnpm.lines();
    let mut app = std::collections::BTreeSet::new();
    while let Some(line) = lines.next() {
        if line.trim() == "katex:" {
            lines.next();
            let version = lines.next().unwrap().trim();
            let version = version.strip_prefix("version: ").unwrap();
            app.insert(version.split('(').next().unwrap().to_owned());
        } else if let Some(version) = line.strip_prefix("  katex@")
            && let Some(version) = version.strip_suffix(':')
            && !version.starts_with('<')
        {
            app.insert(version.split('(').next().unwrap().to_owned());
        }
    }
    let cargo = std::fs::read_to_string(format!("{root}/collaboration-rs/Cargo.lock")).unwrap();
    let ours = cargo
        .split("[[package]]")
        .find(|package| package.contains("name = \"katex-rs\""))
        .and_then(|package| {
            package
                .lines()
                .find_map(|line| line.strip_prefix("version = "))
        })
        .unwrap()
        .trim_matches('"')
        .to_owned();
    let app: Vec<String> = app.into_iter().collect();
    assert!(
        PAIRS
            .iter()
            .any(|(katex, rs)| app == [*katex] && ours == *rs),
        "the app's KaTeX {app:?} and katex-rs {ours} are not a pair katex-rs tracks ({PAIRS:?})"
    );
}

/// Every formula of the corpora draws or is refused, none panics, on a
/// thread with the server's 2 MiB stack; of what KaTeX accepts, only
/// characters a board may not hold are refused: the layout reads every
/// structure KaTeX builds.
#[test]
fn the_hostile_corpus_draws_or_refuses() {
    std::thread::Builder::new()
        .stack_size(2 << 20)
        .spawn(|| {
            let fonts = Fonts::load().unwrap();
            let mut drawn = 0;
            let mut refused = Vec::new();
            for set in ["formulas", "hostile"] {
                for entry in fixture(&format!("{set}.json")).as_array().unwrap() {
                    let tex = entry["tex"].as_str().unwrap();
                    match drawing(tex, &fonts, "a formula") {
                        Ok(formula) => {
                            replay(&formula, Matrix::IDENTITY, &fonts).unwrap();
                            drawn += 1;
                        }
                        Err(Refusal::Board(_) | Refusal::Character(_)) => {}
                        Err(other) => refused.push(format!("{tex:?}: {other}")),
                    }
                }
            }
            assert!(refused.is_empty(), "{}", refused.join("\n"));
            assert!(drawn > 800, "{drawn} drawn");
        })
        .unwrap()
        .join()
        .unwrap();
}

/// Chinese in `\text` draws in Noto Sans TC, where Chrome takes the
/// device's face: an em per ideograph as both have, after KaTeX's own faces
/// and Times New Roman's stand-in lack it. An emoji draws in colour.
#[test]
fn cjk_and_emoji_in_text_fall_back() {
    let fonts = Fonts::load().unwrap();
    let formula = drawing("x+\\text{中文 \u{1F600}}", &fonts, "a formula").unwrap();
    let steps: Vec<_> = formula
        .steps
        .iter()
        .filter_map(|step| match step {
            Step::Text { text, size, .. } => Some((text.clone(), *size)),
            _ => None,
        })
        .collect();
    let (text, size) = steps
        .iter()
        .find(|(text, _)| text.contains('中'))
        .unwrap()
        .clone();
    let items = replay(&formula, Matrix::IDENTITY, &fonts).unwrap();
    let glyphs: Vec<_> = items
        .iter()
        .filter_map(|item| match item {
            display::Item::Glyphs(run) => Some(run.glyphs.clone()),
            _ => None,
        })
        .flatten()
        .collect();
    assert!(glyphs.iter().any(|glyph| fonts.is_colour(glyph.face.id)));
    let face = fonts.katex("KaTeX_Main", 400, false).unwrap();
    let chain = fonts.katex_chain(face, 400, false).unwrap();
    let (_, width) = layout::shape(&fonts, &chain, "中文", size).unwrap();
    assert!((width - 2.0 * size).abs() < 1e-3, "{width}");
    assert!(text.starts_with("中文"));
}

/// The page the Chrome truths were taken on (`truths.json`): plain HTML,
/// its default serif (Times), `line-height: normal`, content boxes.
const TRUTH: Page = Page {
    family: "Times New Roman",
    line_height: None,
    border_box: false,
};

/// A truth step's place, and what it is for the report.
struct Place {
    name: String,
    what: String,
    ours: [f64; 4],
    chrome: [f64; 4],
}

impl Place {
    fn off(&self) -> f64 {
        self.ours
            .iter()
            .zip(self.chrome)
            .map(|(a, b)| (a - b).abs())
            .fold(0.0, f64::max)
    }
}

fn invisible(text: &str) -> String {
    text.chars()
        .filter(|c| !matches!(c, '\u{200B}'..='\u{200D}' | '\u{2060}' | '\u{FEFF}'))
        .collect()
}

/// `layOut`'s steps for the corpus's 62 formulas, laid out as Chrome laid
/// them out (`truths.json`: KaTeX 0.19.0 in Chrome on the plain page,
/// `formula.ts`'s walk, rules as their top and bottom borders, every SVG as
/// a shape): glyph runs (their start and baseline, font), rules, stretched
/// signs and `\cancel`'s strokes (their boxes), and each formula's box,
/// within half a pixel.
#[test]
fn the_walker_lands_where_chrome_does() {
    lands_as("truths.json", TRUTH);
}

/// The same on the app's page (`truths-app.json`: KaTeX 0.19.1 at a device
/// scale of 2 under capy's body font, `line-height: 1.5` and border boxes;
/// every side of every box).
#[test]
fn the_walker_lands_where_the_app_does() {
    lands_as("truths-app.json", APP);
}

fn lands_as(truths: &str, page: Page) {
    let fonts = Fonts::load().unwrap();
    let truths = fixture(truths);
    let mut places = Vec::new();
    let mut fonts_wrong = Vec::new();
    let mut unmatched = Vec::new();
    let mut refused = Vec::new();
    for entry in fixture("formulas.json").as_array().unwrap() {
        let name = entry["name"].as_str().unwrap();
        let tex = entry["tex"].as_str().unwrap();
        let truth = &truths[name];
        if truth.is_null() {
            continue;
        }
        let drawn = match drawing_in(tex, &fonts, name, page, CARD) {
            Ok(drawn) => drawn,
            Err(refusal) => {
                refused.push(format!("{name}: {refusal}"));
                continue;
            }
        };
        let place = |what: String, ours: [f64; 4], chrome: [f64; 4]| Place {
            name: name.to_owned(),
            what,
            ours,
            chrome,
        };
        let n = |value: &Value| value.as_f64().unwrap();
        places.push(place(
            "box".into(),
            [drawn.w, drawn.h, 0.0, 0.0],
            [n(&truth["w"]), n(&truth["h"]), 0.0, 0.0],
        ));
        let steps = truth["steps"].as_array().unwrap();
        // Glyph runs in walk order.
        let ours: Vec<&Step> = drawn
            .steps
            .iter()
            .filter(|step| matches!(step, Step::Text { .. }))
            .collect();
        let mut next = 0;
        // What `\phantom` hides draws nothing, nor does an empty rule.
        let shown = |step: &&Value| step["color"] != "rgba(0, 0, 0, 0)";
        for step in steps
            .iter()
            .filter(|step| step["kind"] == "text")
            .filter(shown)
        {
            let text = invisible(step["text"].as_str().unwrap());
            if text.trim().is_empty() {
                continue;
            }
            let found = ours[next..].iter().position(|ours| match ours {
                Step::Text { text: ours, .. } => *ours == text,
                _ => false,
            });
            let Some(found) = found else {
                unmatched.push(format!("{name}: text {text:?}"));
                continue;
            };
            next += found;
            let Step::Text {
                family,
                weight,
                italic,
                size,
                x,
                y,
                ..
            } = ours[next]
            else {
                unreachable!()
            };
            next += 1;
            let font = step["font"].as_str().unwrap();
            let expected = format!(
                "{} {weight} {}px {family}",
                if *italic { "italic" } else { "normal" },
                (size * 1e4).round() / 1e4
            );
            if font != expected {
                fonts_wrong.push(format!("{name} {text:?}: {font} / ours {expected}"));
            }
            places.push(place(
                format!("text {text:?}"),
                [*x, *y, 0.0, 0.0],
                [n(&step["x"]), n(&step["y"]), 0.0, 0.0],
            ));
        }
        // Rules: a dashed one as its dashes' extent.
        let rules: Vec<[f64; 4]> = drawn
            .steps
            .iter()
            .filter_map(|step| match step {
                Step::Rule { x, y, w, h, .. } => Some([*x, *y, *w, *h]),
                _ => None,
            })
            .collect();
        for step in steps
            .iter()
            .filter(|step| step["kind"] == "rule")
            .filter(shown)
        {
            let chrome = [n(&step["x"]), n(&step["y"]), n(&step["w"]), n(&step["h"])];
            if chrome[2] == 0.0 || chrome[3] == 0.0 {
                continue;
            }
            let along: Vec<&[f64; 4]> = rules
                .iter()
                .filter(|rule| {
                    (rule[1] - chrome[1]).abs() < 1.5
                        && (rule[3] - chrome[3]).abs() < 1.5
                        && rule[0] < chrome[0] + chrome[2]
                        && rule[0] + rule[2] > chrome[0]
                })
                .collect();
            if along.is_empty() {
                unmatched.push(format!("{name}: rule {chrome:?}"));
                continue;
            }
            let left = along.iter().map(|rule| rule[0]).fold(f64::MAX, f64::min);
            let right = along
                .iter()
                .map(|rule| rule[0] + rule[2])
                .fold(f64::MIN, f64::max);
            places.push(place(
                "rule".into(),
                [left, along[0][1], right - left, along[0][3]],
                chrome,
            ));
        }
        // Stretched signs in order; `\cancel`'s pictures as their strokes'
        // box.
        let mut shapes = drawn.steps.iter().filter_map(|step| match step {
            Step::Shape { x, y, w, h, .. } => Some([*x, *y, *w, *h]),
            _ => None,
        });
        let mut strokes: Vec<[f64; 4]> = Vec::new();
        for step in &drawn.steps {
            if let Step::Line { x1, y1, x2, y2, .. } = step {
                let frame = [x1.min(*x2), y1.min(*y2), (x2 - x1).abs(), (y2 - y1).abs()];
                if strokes.last() != Some(&frame) {
                    strokes.push(frame);
                }
            }
        }
        let mut strokes = strokes.into_iter();
        for step in steps.iter().filter(|step| step["kind"] == "shape") {
            let chrome = [n(&step["x"]), n(&step["y"]), n(&step["w"]), n(&step["h"])];
            let lines = step["lines"] == true;
            let ours = if lines { strokes.next() } else { shapes.next() };
            match ours {
                Some(ours) => places.push(place(
                    if lines { "strokes" } else { "shape" }.into(),
                    ours,
                    chrome,
                )),
                None => unmatched.push(format!("{name}: shape {chrome:?}")),
            }
        }
    }
    let within = |limit: f64| places.iter().filter(|place| place.off() <= limit).count();
    let most = places.iter().map(Place::off).fold(0.0, f64::max);
    eprintln!(
        "{} places: {} within 0.2 px, {} within 0.5, {} within 1; at most {most:.4} off",
        places.len(),
        within(0.2),
        within(0.5),
        within(1.0)
    );
    let mut over: Vec<&Place> = places.iter().filter(|place| place.off() > 0.5).collect();
    over.sort_by(|a, b| b.off().total_cmp(&a.off()));
    for place in &over {
        eprintln!(
            "{} {}: off {:.3}, ours {:?}, Chrome {:?}",
            place.name,
            place.what,
            place.off(),
            place.ours,
            place.chrome
        );
    }
    for line in refused.iter().chain(&unmatched).chain(&fonts_wrong) {
        eprintln!("{line}");
    }
    assert!(over.is_empty() && unmatched.is_empty() && fonts_wrong.is_empty());
}
