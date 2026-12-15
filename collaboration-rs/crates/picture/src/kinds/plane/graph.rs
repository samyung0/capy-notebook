//! The graph model every graph surface holds (`graph/model.ts`), read from
//! a stored element, and `drawGraph` / `drawMarks` (`graph/draw.ts`): paper,
//! clip, grid and axes, then the elements, then the edge.

use std::collections::HashMap;

use tiny_skia::Color;
use yrs::Any;

use super::super::Align;
use super::canvas::{Baseline, Canvas};
use super::{elements, grid};
use crate::Refusal;
use crate::text::Font;

pub type Vec2 = [f64; 2];

/// A label's text size until one is set (`LABEL_SIZE`).
pub const LABEL_SIZE: f64 = 15.0;

/// The camera (`graph/view.ts` `View`): the plane's left and top edges in
/// its units, and pixels per unit on each axis.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct View {
    pub left: f64,
    pub top: f64,
    pub ppu_x: f64,
    pub ppu_y: f64,
}

/// A graph's colours (`graph/paper.ts`), `EXPORT_PAPER` in Done's picture:
/// the light paper made opaque (`cardPaper` under `asImage`).
#[derive(Clone, Copy, Debug)]
pub struct Paper {
    pub axis: Color,
    pub edge: Option<Color>,
    pub dense_hatch: bool,
    pub dark_hatch: bool,
    pub thick_hatch: bool,
    pub ink: Option<Color>,
    pub major: Color,
    pub minor: Color,
    pub number: Color,
    pub paper: Color,
    pub rule: Color,
    pub text: Color,
}

fn rgb(hex: u32) -> Color {
    Color::from_rgba8((hex >> 16) as u8, (hex >> 8) as u8, hex as u8, 255)
}

pub fn export_paper() -> Paper {
    Paper {
        axis: rgb(0x6f6f6c),
        edge: Some(rgb(0xd9d9d6)),
        dense_hatch: false,
        dark_hatch: false,
        thick_hatch: false,
        ink: Some(rgb(0x000000)),
        major: rgb(0xdededb),
        minor: rgb(0xf1f1ef),
        number: rgb(0x55555b),
        paper: rgb(0xffffff),
        rule: rgb(0xe4e4e2),
        text: rgb(0x1d1d1f),
    }
}

/// Where a graph is drawn and how it is seen (`Screen`): the frame in the
/// canvas's units, the camera and the paper.
pub struct Screen {
    pub frame: [f64; 4],
    pub view: View,
    pub paper: Paper,
}

impl Screen {
    pub fn x(&self, x: f64) -> f64 {
        self.frame[0] + (x - self.view.left) * self.view.ppu_x
    }

    pub fn y(&self, y: f64) -> f64 {
        self.frame[1] + (self.view.top - y) * self.view.ppu_y
    }

    pub fn s(&self, [x, y]: Vec2) -> Vec2 {
        [self.x(x), self.y(y)]
    }
}

/// A canvas shape's figure line (`ShapeLine`): its polygons, circles,
/// polylines and ellipses in the shape's own line colour and width.
#[derive(Clone, Copy, Debug)]
pub struct ShapeLine {
    pub ink: Option<Color>,
    pub width: f64,
}

/// One graph element (`GraphElement`): its id, hidden and dashed, and what
/// it is.
#[derive(Clone, Debug, PartialEq)]
pub struct Element {
    pub id: String,
    pub hidden: bool,
    pub dash: &'static [f64],
    pub weight: f64,
    pub label_offset: Vec2,
    pub hatch: bool,
    pub kind: Kind,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Arrow {
    None,
    End,
    Both,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Kind {
    /// A formula row: LaTeX read as a function or an implicit curve
    /// (`super::expression`).
    Expression {
        latex: String,
        fill_range: Option<Vec2>,
        fill_to: Option<String>,
    },
    Point {
        name: Option<String>,
        coords: Vec2,
        dotless: bool,
    },
    Line {
        points: [String; 2],
    },
    Segment {
        points: [String; 2],
        ticks: u32,
        parallel: u32,
        arrow: Arrow,
        leader: bool,
        label: Option<String>,
        measure: bool,
    },
    Circle {
        center: String,
        radius: f64,
    },
    Text {
        coords: Vec2,
        text: String,
        size: Option<f64>,
    },
    Angle {
        points: [String; 3],
        label: Option<String>,
        measure: bool,
        arcs: f64,
        arc_scale: f64,
        label_distance: f64,
        reflex: bool,
    },
    Arc {
        fill_to: Vec<String>,
        center: String,
        points: [String; 2],
        clockwise: bool,
    },
    Sector {
        center: String,
        points: [String; 2],
        clockwise: bool,
        shade: bool,
    },
    Polygon {
        points: Vec<String>,
        shade: bool,
    },
    Polyline {
        coords: Vec<Vec2>,
        arrow: bool,
    },
    Curve {
        coords: Vec<Vec2>,
        handles: Option<Vec<[Vec2; 2]>>,
    },
    Ellipse {
        center: Vec2,
        radii: Vec2,
    },
    /// A LaTeX formula laid out by KaTeX, centred on its point, at `size`
    /// pixels (`FORMULA_SIZE` without one).
    Formula {
        latex: String,
        coords: Vec2,
        size: Option<f64>,
    },
}

/// A stored element's fields, read as the model's types; a wrong type is
/// refused, naming where.
struct Fields<'a> {
    map: &'a HashMap<String, Any>,
    what: &'a str,
}

impl<'a> Fields<'a> {
    fn wrong(&self, key: &str) -> Refusal {
        Refusal::Board(format!("{}: {key}", self.what))
    }

    fn get(&self, key: &str) -> Option<&'a Any> {
        match self.map.get(key) {
            None | Some(Any::Null | Any::Undefined) => None,
            Some(value) => Some(value),
        }
    }

    fn number(&self, key: &str) -> Result<Option<f64>, Refusal> {
        match self.get(key) {
            None => Ok(None),
            Some(value) => number(value).map(Some).ok_or_else(|| self.wrong(key)),
        }
    }

    fn angle_scale(&self, key: &str) -> Result<f64, Refusal> {
        let n = self.number(key)?.unwrap_or(1.0);
        if matches!(n, 0.5 | 1.0 | 1.5 | 2.0 | 3.0) {
            Ok(n)
        } else {
            Err(self.wrong(key))
        }
    }

    fn required(&self, key: &str) -> Result<f64, Refusal> {
        self.number(key)?.ok_or_else(|| self.wrong(key))
    }

    fn flag(&self, key: &str) -> Result<bool, Refusal> {
        match self.get(key) {
            None => Ok(false),
            Some(Any::Bool(value)) => Ok(*value),
            Some(_) => Err(self.wrong(key)),
        }
    }

    fn text(&self, key: &str) -> Result<Option<String>, Refusal> {
        match self.get(key) {
            None => Ok(None),
            Some(Any::String(text)) => Ok(Some(text.to_string())),
            Some(_) => Err(self.wrong(key)),
        }
    }

    fn vec2(&self, key: &str) -> Result<Vec2, Refusal> {
        self.get(key).and_then(vec2).ok_or_else(|| self.wrong(key))
    }

    fn optional_pair(&self, key: &str) -> Result<Option<Vec2>, Refusal> {
        self.get(key)
            .map(|v| vec2(v).ok_or_else(|| self.wrong(key)))
            .transpose()
    }

    fn one_to_three(&self, key: &str) -> Result<Option<u32>, Refusal> {
        match self.number(key)? {
            None => Ok(None),
            Some(n @ (1.0 | 2.0 | 3.0)) => Ok(Some(n as u32)),
            Some(_) => Err(self.wrong(key)),
        }
    }

    fn coords(&self, key: &str) -> Result<Vec<Vec2>, Refusal> {
        match self.get(key) {
            Some(Any::Array(items)) => items
                .iter()
                .map(|item| vec2(item).ok_or_else(|| self.wrong(key)))
                .collect(),
            _ => Err(self.wrong(key)),
        }
    }

    fn ids(&self, key: &str) -> Result<Vec<String>, Refusal> {
        match self.get(key) {
            Some(Any::Array(items)) => items
                .iter()
                .map(|item| match item {
                    Any::String(id) => Ok(id.to_string()),
                    _ => Err(self.wrong(key)),
                })
                .collect(),
            _ => Err(self.wrong(key)),
        }
    }

    fn id_array<const N: usize>(&self, key: &str) -> Result<[String; N], Refusal> {
        self.ids(key)?.try_into().map_err(|_| self.wrong(key))
    }
}

pub fn number(value: &Any) -> Option<f64> {
    match value {
        Any::Number(n) if n.is_finite() => Some(*n),
        Any::BigInt(n) => Some(*n as f64),
        _ => None,
    }
}

pub fn vec2(value: &Any) -> Option<Vec2> {
    match value {
        Any::Array(pair) => match pair.as_ref() {
            [x, y] => Some([number(x)?, number(y)?]),
            _ => None,
        },
        _ => None,
    }
}

/// A stored graph element; `what` names it in a refusal.
pub fn element(map: &HashMap<String, Any>, what: &str) -> Result<Element, Refusal> {
    let f = Fields { map, what };
    let id = f.text("id")?.ok_or_else(|| f.wrong("id"))?;
    let kind = match f.text("type")?.as_deref() {
        Some("expression") => Kind::Expression {
            latex: f.text("latex")?.ok_or_else(|| f.wrong("latex"))?,
            fill_range: f.optional_pair("fillRange")?,
            fill_to: f.text("fillTo")?,
        },
        Some("formula") => Kind::Formula {
            latex: f.text("latex")?.ok_or_else(|| f.wrong("latex"))?,
            coords: f.vec2("coords")?,
            size: f.number("size")?,
        },
        Some("point") => Kind::Point {
            name: f.text("name")?,
            coords: f.vec2("coords")?,
            dotless: f.flag("dotless")?,
        },
        Some("line") => Kind::Line {
            points: f.id_array("points")?,
        },
        Some("segment") => Kind::Segment {
            points: f.id_array("points")?,
            ticks: f.number("ticks")?.map_or(0, |n| n.max(0.0) as u32),
            parallel: f.one_to_three("parallel")?.unwrap_or(0),
            arrow: match f.get("arrow") {
                None | Some(Any::Bool(false)) => Arrow::None,
                Some(Any::Bool(true)) => Arrow::End,
                Some(Any::String(value)) if value.as_ref() == "both" => Arrow::Both,
                _ => return Err(f.wrong("arrow")),
            },
            leader: f.flag("leader")?,
            label: f.text("label")?,
            measure: f.flag("measure")?,
        },
        Some("circle") => Kind::Circle {
            center: f.text("center")?.ok_or_else(|| f.wrong("center"))?,
            radius: f.required("radius")?,
        },
        Some("text") => Kind::Text {
            coords: f.vec2("coords")?,
            text: f.text("text")?.ok_or_else(|| f.wrong("text"))?,
            size: f.number("size")?,
        },
        Some("angle") => Kind::Angle {
            points: f.id_array("points")?,
            label: f.text("label")?,
            measure: f.flag("measure")?,
            arc_scale: f.angle_scale("arcScale")?,
            label_distance: f.angle_scale("labelDistance")?,
            arcs: f.number("arcs")?.unwrap_or(1.0),
            reflex: f.flag("reflex")?,
        },
        Some("arc") => Kind::Arc {
            fill_to: match f.get("fillTo") {
                None => Vec::new(),
                Some(Any::Array(ids)) if (1..12).contains(&ids.len()) => f.ids("fillTo")?,
                Some(Any::String(id)) => vec![id.to_string()],
                _ => return Err(f.wrong("fillTo")),
            },
            center: f.text("center")?.ok_or_else(|| f.wrong("center"))?,
            points: f.id_array("points")?,
            clockwise: f.flag("clockwise")?,
        },
        Some("sector") => Kind::Sector {
            center: f.text("center")?.ok_or_else(|| f.wrong("center"))?,
            points: f.id_array("points")?,
            clockwise: f.flag("clockwise")?,
            shade: f.flag("shade")?,
        },
        Some("polygon") => Kind::Polygon {
            points: f.ids("points")?,
            shade: f.flag("shade")?,
        },
        Some("polyline") => Kind::Polyline {
            coords: f.coords("coords")?,
            arrow: f.flag("arrow")?,
        },
        Some("curve") => {
            let coords = f.coords("coords")?;
            let handles = match f.get("handles") {
                None => None,
                Some(Any::Array(items)) => Some(
                    items
                        .iter()
                        .map(|pair| match pair {
                            Any::Array(two) => match two.as_ref() {
                                [a, b] => Some([vec2(a)?, vec2(b)?]),
                                _ => None,
                            },
                            _ => None,
                        })
                        .collect::<Option<Vec<_>>>()
                        .ok_or_else(|| f.wrong("handles"))?,
                ),
                Some(_) => return Err(f.wrong("handles")),
            };
            // `handles[i]` is read for every point a piece starts or ends on.
            if handles.as_ref().is_some_and(|h| h.len() < coords.len()) {
                return Err(f.wrong("handles"));
            }
            Kind::Curve { coords, handles }
        }
        Some("ellipse") => Kind::Ellipse {
            center: f.vec2("center")?,
            radii: f.vec2("radii")?,
        },
        _ => return Err(f.wrong("type")),
    };
    let label_offset = f.optional_pair("labelOffset")?.unwrap_or([0.0; 2]);
    if label_offset.iter().any(|d| d.abs() > 512.0) {
        return Err(f.wrong("labelOffset"));
    }
    Ok(Element {
        id,
        hidden: f.flag("hidden")?,
        dash: match f.get("dash") {
            None | Some(Any::Bool(false)) => &[],
            Some(Any::Bool(true)) => &[7.0, 5.0],
            Some(Any::String(kind)) if kind.as_ref() == "dotted" => &[1.0, 5.0],
            _ => return Err(f.wrong("dash")),
        },
        weight: f64::from(f.one_to_three("weight")?.unwrap_or(2)),
        label_offset,
        hatch: f.flag("hatch")?,
        kind,
    })
}

/// The canvas font `${size}px Arial, sans-serif`.
pub fn arial<'a>(canvas: &Canvas<'a>, size: f64) -> Result<Font<'a>, Refusal> {
    Font::new(canvas.fonts, "Arial", "400", false, size)
}

/// `haloText`: text with a halo of the paper, so grid lines don't cross it;
/// filled in the canvas's fill colour.
#[allow(clippy::too_many_arguments)]
pub fn halo_text(
    canvas: &mut Canvas,
    paper: &Paper,
    font: &Font,
    text: &str,
    x: f64,
    y: f64,
    align: Align,
    baseline: Baseline,
) -> Result<(), Refusal> {
    if text.is_empty() {
        return Ok(());
    }
    canvas.set_line_width(3.0);
    canvas.pen.stroke = Some(paper.paper);
    canvas.stroke_text(font, text, x, y, align, baseline)?;
    canvas.fill_text(font, text, x, y, align, baseline)
}

/// `drawGraph` with the plane's board: paper,
/// grid or rings, elements, all clipped to the frame, then its edge.
pub fn draw_graph(
    canvas: &mut Canvas,
    screen: &Screen,
    grid: grid::Grid,
    elements: &[Element],
) -> Result<(), Refusal> {
    let [x, y, w, h] = screen.frame;
    canvas.begin_path();
    canvas.rect(x, y, w, h);
    canvas.pen.fill = Some(screen.paper.paper);
    canvas.fill();
    canvas.clipped(screen.frame, |canvas| {
        grid::draw(canvas, screen, grid)?;
        elements::draw(canvas, screen, elements, None)
    })?;
    if let Some(edge) = screen.paper.edge {
        canvas.pen.stroke = Some(edge);
        canvas.set_line_width(1.0);
        canvas.set_line_dash(&[]);
        canvas.stroke_rect(x, y, w, h);
    }
    Ok(())
}

/// `drawMarks`: only the elements, on whatever is under them.
pub fn draw_marks(
    canvas: &mut Canvas,
    screen: &Screen,
    elements: &[Element],
    shapes: ShapeLine,
) -> Result<(), Refusal> {
    elements::draw(canvas, screen, elements, Some(shapes))
}
