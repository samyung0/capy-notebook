//! Plane cards (`boardPlane.ts` `planeRenderer`, `drawPlane`): the graph
//! engine's `drawGraph` (`graph/draw.ts`) seen through the card's stored
//! view and grid options, in the card's box turned about its middle.
//! Cartesian scales can differ. Polar units stay square. Labels in
//! Liberation Sans for the browser's Arial (plan §4).
//!
//! The submodules are the engine, shared with charts (`canvas`, `number`)
//! and shape marks (`graph`, `elements`); formula rows are read and sampled
//! by `expression` and `curves`.

pub(super) mod canvas;
pub(super) mod curves;
pub(super) mod elements;
pub(super) mod expression;
pub(super) mod graph;
pub(super) mod grid;
pub(super) mod number;

use std::collections::HashMap;

use yrs::Any;

use super::{Ctx, Props};
use crate::board::{Item, Value};
use crate::{Refusal, display};
use canvas::Canvas;
use graph::{Screen, View, export_paper};

/// `readElements` (`graph/keyed.ts`): a keyed list's items, each stored as
/// `{element, order}` under its id, by order key and then id. An entry that
/// is not one is refused, as the editor would fail to draw it, or with
/// `skip` left out (`isElementEntry`, as a shape's marks are read).
pub fn keyed<'v>(
    value: Option<&'v Value>,
    what: &str,
    skip: bool,
) -> Result<Vec<&'v HashMap<String, Any>>, Refusal> {
    let entries = match value {
        None => return Ok(Vec::new()),
        Some(Value::Map(entries)) => entries,
        Some(_) => return Err(Refusal::Board(what.to_owned())),
    };
    let mut items: Vec<(&str, &str, &HashMap<String, Any>)> = Vec::new();
    for (id, entry) in entries {
        let read = match entry {
            Value::Plain(Any::Map(entry)) => match (entry.get("order"), entry.get("element")) {
                (Some(Any::String(order)), Some(Any::Map(element))) if matches!(element.get("id"), Some(Any::String(own)) if **own == **id) => {
                    Some((order.as_ref(), element.as_ref()))
                }
                _ => None,
            },
            _ => None,
        };
        match read {
            Some((order, element)) => items.push((order, id.as_str(), element)),
            None if skip => {}
            None => return Err(Refusal::Board(format!("{what}: {id}"))),
        }
    }
    items.sort_by(|a, b| a.0.cmp(b.0).then(a.1.cmp(b.1)));
    Ok(items.into_iter().map(|(_, _, element)| element).collect())
}

pub fn draw(item: &Item, ctx: &Ctx) -> Result<Vec<display::Item>, Refusal> {
    let p = Props(item);
    let [x, y, w, h] = p.xywh()?;
    let rotate = p.number("rotate", 0.0)?;
    let ppu_x = p.number("ppu", 41.0)?;
    let (ppu_y, grid) = if p.boolean("polar", false)? {
        (ppu_x, grid::Grid::Polar)
    } else {
        (
            p.number("ppuY", ppu_x)?,
            grid::Grid::Cartesian {
                lines: !p.boolean("hideGrid", false)?,
                x_axis: !p.boolean("hideXAxis", false)?,
                y_axis: !p.boolean("hideYAxis", false)?,
                numbers: !p.boolean("hideNumbers", false)?,
                x_ticks: p.boolean("xTicks", false)?,
                y_ticks: p.boolean("yTicks", false)?,
                outside_ticks: p.boolean("outsideTicks", false)?,
                arrows: p.boolean("axisArrows", false)?,
            },
        )
    };
    let what = format!("plane {}", item.id);
    let elements = keyed(p.raw("elements"), &what, false)?
        .into_iter()
        .map(|element| graph::element(element, &what))
        .collect::<Result<Vec<_>, _>>()?;
    let mut paper = export_paper();
    if p.boolean("borderless", false)? {
        paper.edge = None;
    }
    paper.dense_hatch = p.boolean("denseHatch", false)?;
    paper.dark_hatch = p.boolean("darkHatch", false)?;
    paper.thick_hatch = p.boolean("thickHatch", false)?;
    let screen = Screen {
        frame: [0.0, 0.0, w, h],
        view: View {
            left: p.number("x0", 0.0)?,
            top: p.number("y0", 0.0)?,
            ppu_x,
            ppu_y,
        },
        paper,
    };
    // Turned round its middle, as a formula card is.
    let matrix = ctx
        .frame
        .origin(x, y)
        .translate(w / 2.0, h / 2.0)
        .rotate(rotate)
        .translate(-w / 2.0, -h / 2.0);
    let mut canvas = Canvas::new(ctx.fonts, matrix);
    graph::draw_graph(&mut canvas, &screen, grid, &elements)?;
    Ok(canvas.items)
}

#[cfg(test)]
pub(super) mod tests {
    use std::collections::BTreeMap;

    use super::*;
    use crate::Fonts;

    /// An element of the board from JSON: `{"$map": {…}}` for a Y.Map of
    /// keyed entries, anything else plain.
    pub fn item(kind: &str, json: &str) -> Item {
        let value: Any = Any::from_json(json).unwrap();
        let Any::Map(fields) = value else {
            panic!("an element is a map")
        };
        let props = fields
            .iter()
            .map(|(key, value)| {
                let stored = match value {
                    Any::Map(inner) if inner.contains_key("$map") => match &inner["$map"] {
                        Any::Map(entries) => Value::Map(
                            entries
                                .iter()
                                .map(|(id, entry)| (id.clone(), Value::Plain(entry.clone())))
                                .collect::<BTreeMap<_, _>>(),
                        ),
                        _ => panic!("$map holds a map"),
                    },
                    other => Value::Plain(other.clone()),
                };
                (key.clone(), stored)
            })
            .collect();
        Item {
            id: "card".into(),
            kind: kind.into(),
            block: false,
            props,
            locked: false,
            index: "a0".into(),
            groups: Vec::new(),
        }
    }

    pub fn drawn(item: &Item) -> Result<Vec<display::Item>, Refusal> {
        let fonts = Fonts::load().unwrap();
        let images = HashMap::<String, Vec<u8>>::new();
        let read = crate::board::Read {
            area: [0.0, 0.0],
            items: Vec::new(),
            layers: Vec::new(),
        };
        let ctx = Ctx::new(&read, &fonts, &images, HashMap::new()).unwrap();
        super::super::element(item, &ctx)
    }

    fn plane(elements: &str, rotate: f64) -> Item {
        item(
            "plane",
            &format!(
                r#"{{"xywh":"[0,0,300,200]","ppu":40,"x0":-1,"y0":4,"rotate":{rotate},"elements":{{"$map":{elements}}}}}"#
            ),
        )
    }

    #[derive(Debug, Default, PartialEq)]
    struct Drawing {
        grid: usize,
        axes: Vec<[f32; 2]>,
        numbers: usize,
        line: Vec<[f32; 2]>,
    }

    // A unit diagonal on the same 300 × 200 card as the row tests.
    fn diagonal(options: &str) -> Drawing {
        let mut card = plane(
            r#"{"l":{"order":"a1","element":{"id":"l","type":"polyline","coords":[[0,0],[1,1]]}}}"#,
            0.0,
        );
        card.props.extend(item("plane", options).props);
        let paper = export_paper();
        let mut drawing = Drawing::default();
        for part in drawn(&card).unwrap() {
            let display::Item::Clip { items, .. } = part else {
                continue;
            };
            for entry in items {
                match entry {
                    display::Item::Stroke { color, path, .. } => {
                        let points = path.points().iter().map(|p| [p.x, p.y]);
                        if color == paper.axis {
                            drawing.axes.extend(points);
                        } else if color == paper.major || color == paper.minor {
                            drawing.grid += 1;
                        } else if Some(color) == paper.ink {
                            drawing.line.extend(points);
                        }
                    }
                    display::Item::Glyphs(_) => drawing.numbers += 1,
                    _ => {}
                }
            }
        }
        drawing
    }

    #[test]
    fn cartesian_marks_and_axis_numbers_follow_their_own_scale() {
        let x = diagonal(r#"{"ppuY":20,"hideGrid":true,"hideYAxis":true}"#);
        assert_eq!(x.line, [[40., 80.], [80., 60.]]);
        assert_eq!(x.axes, [[0., 80.], [300., 80.]]);
        assert_eq!(x.grid, 0);
        assert_eq!(x.numbers, 3); // 2, 4, 6
        let y = diagonal(r#"{"ppuY":20,"hideXAxis":true}"#);
        assert_eq!(y.axes, [[40., 0.], [40., 200.]]);
        assert_eq!(y.grid, 2);
        assert_eq!(y.numbers, 5); // −6, −4, −2, 2, 4
        let plain = diagonal(r#"{"hideNumbers":true}"#);
        assert_eq!(plain.axes.len(), 4);
        assert_eq!(plain.numbers, 0);
        assert_eq!(plain.line, [[40., 160.], [80., 120.]]);
    }

    #[test]
    fn cartesian_ticks_follow_visible_axes_without_numbers_or_grid() {
        let drawn = diagonal(
            r#"{"hideGrid":true,"hideNumbers":true,"axisArrows":true,"xTicks":true,"yTicks":true,"outsideTicks":true,"borderless":true}"#,
        );
        // x=2 and y=2. The y tick at the upper edge would overlap the arrow.
        assert!(
            drawn
                .axes
                .windows(2)
                .any(|p| p == [[120., 160.], [120., 166.]])
        );
        assert!(drawn.axes.windows(2).any(|p| p == [[40., 80.], [34., 80.]]));
        assert_eq!(drawn.numbers, 0);
        assert_eq!(drawn.grid, 0);
    }

    #[test]
    fn polar_units_and_spokes_ignore_cartesian_options() {
        let polar = diagonal(r#"{"polar":true}"#);
        assert_eq!(polar.line, [[40., 160.], [80., 120.]]);
        assert_eq!(
            polar,
            diagonal(
                r#"{"polar":true,"ppuY":20,"hideGrid":true,"hideXAxis":true,"hideYAxis":true,"hideNumbers":true}"#
            )
        );
    }

    #[test]
    fn formulas_and_rows_draw_unless_hidden() {
        let formula = r#"{"f":{"order":"a1","element":{"id":"f","type":"formula","coords":[0,0],"latex":"x^2"HIDDEN}}}"#;
        let row = |latex: &str, hidden: &str| {
            plane(
                &format!(
                    r#"{{"r":{{"order":"a1","element":{{"id":"r","type":"expression","latex":"{latex}"{hidden}}}}}}}"#
                ),
                0.0,
            )
        };
        fn count(items: &[display::Item], glyphs: bool) -> usize {
            items
                .iter()
                .map(|item| match item {
                    display::Item::Glyphs(_) if glyphs => 1,
                    display::Item::Stroke { .. } if !glyphs => 1,
                    display::Item::Clip { items, .. }
                    | display::Item::ClipPath { items, .. }
                    | display::Item::Layer { items, .. } => count(items, glyphs),
                    _ => 0,
                })
                .sum()
        }
        let shown = drawn(&plane(&formula.replace("HIDDEN", ""), 0.0)).unwrap();
        let hidden = drawn(&plane(&formula.replace("HIDDEN", r#","hidden":true"#), 0.0)).unwrap();
        // x and its square, as two runs.
        assert_eq!(count(&shown, true), count(&hidden, true) + 2);
        let strokes =
            |latex: &str, hidden: &str| count(&drawn(&row(latex, hidden)).unwrap(), false);
        let none = strokes("y=2x", r#","hidden":true"#);
        assert_eq!(strokes("y=2x", ""), none + 1);
        assert_eq!(strokes("x^{2}+y^{2}=4", ""), none + 1);
        // A row the browser can't read draws nothing, as in the browser.
        assert_eq!(strokes("y=kx", ""), none);
    }

    #[test]
    fn a_card_clips_to_its_turned_box() {
        let points =
            r#"{"a":{"order":"a1","element":{"id":"a","type":"point","coords":[1,1],"name":"A"}}}"#;
        let clip = |items: &[display::Item]| {
            items.iter().find_map(|item| match item {
                display::Item::Clip { rect, .. } => Some(*rect),
                _ => None,
            })
        };
        // Done's scale is 1568 / 1920; turned 90° the 300 × 200 card stands
        // 200 wide about its middle.
        let scale = 1568.0 / 1920.0;
        let upright = clip(&drawn(&plane(points, 0.0)).unwrap()).unwrap();
        assert!((upright.width() - 300.0 * scale as f32).abs() < 1e-3);
        let turned = clip(&drawn(&plane(points, 90.0)).unwrap()).unwrap();
        assert!((turned.width() - 200.0 * scale as f32).abs() < 1e-3);
        assert!((turned.left() - 50.0 * scale as f32).abs() < 1e-3);
        let off = drawn(&plane(points, 30.0)).unwrap();
        assert!(
            off.iter()
                .any(|item| matches!(item, display::Item::ClipPath { .. }))
        );
    }

    #[test]
    fn a_malformed_entry_is_refused() {
        let bad = r#"{"a":{"order":"a1","element":{"id":"b","type":"point","coords":[1,1]}}}"#;
        assert!(matches!(drawn(&plane(bad, 0.0)), Err(Refusal::Board(_))));
    }
}
