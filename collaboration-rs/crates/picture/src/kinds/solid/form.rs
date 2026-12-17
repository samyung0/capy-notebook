//! A solid card's stored value (`solid/form.ts`): its parts stacked face to
//! face, and the marks made on them, each ref stored on the parts it stands
//! on; read from the board, and the marks put on the form's parts as the
//! drawing reads them (`placedMarks`).

use std::collections::HashMap;

use yrs::Any;

use super::super::plane::graph::number;
use crate::Refusal;

/// `SolidKind`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Cube,
    Cuboid,
    Prism,
    Pyramid,
    TriangularPyramid,
    RectangularPyramid,
    Cylinder,
    Cone,
    Sphere,
    Hemisphere,
    Frustum,
    Surface,
}

impl Kind {
    pub fn of(name: &str) -> Option<Kind> {
        Some(match name {
            "surface" => Kind::Surface,
            "cube" => Kind::Cube,
            "cuboid" => Kind::Cuboid,
            "prism" => Kind::Prism,
            "pyramid" => Kind::Pyramid,
            "triangularPyramid" => Kind::TriangularPyramid,
            "rectangularPyramid" => Kind::RectangularPyramid,
            "cylinder" => Kind::Cylinder,
            "cone" => Kind::Cone,
            "sphere" => Kind::Sphere,
            "hemisphere" => Kind::Hemisphere,
            "frustum" => Kind::Frustum,
            _ => return None,
        })
    }

    /// Each kind's sizes on its own (`SIZE_KEYS`).
    fn sizes(self) -> &'static [&'static str] {
        match self {
            Kind::Cone | Kind::Cylinder => &["r", "h"],
            Kind::Surface => &[],
            Kind::Cube => &["a"],
            Kind::Cuboid | Kind::TriangularPyramid | Kind::RectangularPyramid => &["w", "d", "h"],
            Kind::Frustum => &["r", "t", "h"],
            Kind::Hemisphere | Kind::Sphere => &["r"],
            Kind::Prism => &["w", "h", "l"],
            Kind::Pyramid => &["w", "h"],
        }
    }

    /// A stacked part's own sizes (`TOP_SIZE_KEYS`).
    fn top_sizes(self) -> &'static [&'static str] {
        match self {
            Kind::Hemisphere => &[],
            _ => &["h"],
        }
    }
}

/// `TopFace`: what a part's top leaves for another.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TopFace {
    Round,
    Square,
}

/// `topFaceOf`.
pub fn top_face_of(kind: Kind) -> Option<TopFace> {
    match kind {
        Kind::Cube | Kind::Cuboid => Some(TopFace::Square),
        Kind::Cylinder | Kind::Frustum => Some(TopFace::Round),
        _ => None,
    }
}

/// `fitsOn`: what stacks on each top face (`TOPS`).
fn fits_on(below: Kind, kind: Kind) -> bool {
    match top_face_of(below) {
        Some(TopFace::Square) => matches!(kind, Kind::Pyramid | Kind::Cuboid),
        Some(TopFace::Round) => matches!(kind, Kind::Cone | Kind::Hemisphere),
        None => false,
    }
}

/// A part as stored (`SolidPart`): its id, kind and the sizes it holds, each
/// present as `'a' in part` reads it.
#[derive(Clone, Debug, PartialEq)]
pub struct Part {
    pub id: String,
    pub kind: Kind,
    pub surface: Option<super::surface::Surface>,
    pub a: Option<f64>,
    pub d: Option<f64>,
    pub h: Option<f64>,
    pub l: Option<f64>,
    pub r: Option<f64>,
    pub t: Option<f64>,
    pub w: Option<f64>,
}

/// A stored form, by `isSolidForm`'s shape: at least one part, the bottom one
/// a solid with exactly its sizes, each above it a top the one below takes
/// with exactly its own height. Its id format, ids being distinct and the
/// size range, which the drawing doesn't read, are left to the board's rules;
/// sizes must be finite and above zero. Anything else is refused.
pub fn read_form(value: Option<&Any>, what: &str) -> Result<Vec<Part>, Refusal> {
    let wrong = || Refusal::Board(format!("{what}: form"));
    let Some(Any::Array(parts)) = value else {
        return Err(wrong());
    };
    let mut form: Vec<Part> = Vec::with_capacity(parts.len());
    for part in parts.iter() {
        let Any::Map(fields) = part else {
            return Err(wrong());
        };
        let kind = match fields.get("kind") {
            Some(Any::String(kind)) => Kind::of(kind).ok_or_else(wrong)?,
            _ => return Err(wrong()),
        };
        let id = match fields.get("id") {
            Some(Any::String(id)) => id.to_string(),
            _ => return Err(wrong()),
        };
        let sizes = match form.last() {
            None => kind.sizes(),
            Some(below) if fits_on(below.kind, kind) => kind.top_sizes(),
            Some(_) => return Err(wrong()),
        };
        let surface = if kind == Kind::Surface {
            Some(super::surface::read(fields).ok_or_else(wrong)?)
        } else {
            None
        };
        if surface.is_none() && fields.len() != sizes.len() + 2 {
            return Err(wrong());
        }
        let mut read = Part {
            id,
            kind,
            surface,
            a: None,
            d: None,
            h: None,
            l: None,
            r: None,
            t: None,
            w: None,
        };
        for key in sizes {
            let size = fields
                .get(*key)
                .and_then(number)
                .filter(|size| *size > 0.0)
                .ok_or_else(wrong)?;
            let slot = match *key {
                "a" => &mut read.a,
                "d" => &mut read.d,
                "h" => &mut read.h,
                "l" => &mut read.l,
                "r" => &mut read.r,
                "t" => &mut read.t,
                _ => &mut read.w,
            };
            *slot = Some(size);
        }
        form.push(read);
    }
    if form.is_empty() {
        return Err(wrong());
    }
    Ok(form)
}

// ---------------------------------------------------------------- marks

/// `LengthAt`'s side: beside a round side's outline, on the screen's left or
/// right.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Side {
    Left,
    Right,
}

/// Where a ref sits on its part (`PointRef`, `FaceRef`, and `LengthAt`'s
/// part refs). Indices are kept as stored numbers: one that is not a corner
/// or face of its part reads as missing there, as an array read does.
#[derive(Clone, Debug, PartialEq)]
pub enum At {
    /// A corner (`CornerRef`).
    Corner(f64),
    Along(String, f64),
    Crossing(String, String),
    Through(String, f64),
    /// A share `t` along an edge from its first corner.
    Edge([f64; 2], f64),
    /// A place on a flat face: face, u, v.
    Spot(f64, f64, f64),
    /// A flat face (`FaceRef`).
    Face(f64),
    /// A length label on an edge.
    LengthEdge([f64; 2]),
    /// A length label beside a round side's outline.
    Side(Side),
    /// A free label, in fractions of the card frame.
    Free([f64; 2]),
    /// A cut through a round part, located along its plane normal.
    Section {
        t: f64,
        tilt: f64,
        bearing: f64,
    },
}

/// A ref on a part: stored, `P` is its place in the mark's `on` (a number);
/// placed, the form's part it stands on (None for none).
#[derive(Clone, Debug, PartialEq)]
pub struct Ref<P> {
    pub part: P,
    pub at: At,
}

/// Where a length label sits: on a part (an edge or a round side), or on a
/// segment mark by its id.
#[derive(Clone, Debug, PartialEq)]
pub enum LengthAt<R> {
    On(R),
    Segment(String),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Style {
    Solid,
    Dashed,
    Dotted,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SegmentPen {
    pub style: Option<Style>,
    pub weight: u8,
    pub parallel: u8,
    pub ticks: u8,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Measure {
    Radius,
    Diameter,
    Slant,
    Distance,
    Area,
}

/// `MarkBody`.
#[derive(Clone, Debug, PartialEq)]
pub enum Body<R> {
    Name {
        leader: bool,
        at: R,
        text: Option<String>,
    },
    Point {
        leader: bool,
        at: R,
        text: Option<String>,
    },
    Text {
        at: R,
        text: String,
    },
    Shade {
        at: Vec<R>,
    },
    Section {
        at: R,
        shaded: bool,
        measure: Option<Measure>,
        text: Option<String>,
    },
    SectionLabel {
        at: Vec<R>,
        base: Option<f64>,
        text: Option<String>,
    },
    Segment {
        pen: SegmentPen,
        from: R,
        to: R,
    },
    PlaneAngle {
        at: [R; 4],
        text: Option<String>,
    },
    Angle {
        at: [R; 3],
        text: Option<String>,
    },
    LineFace {
        face: R,
        line: [R; 2],
        text: Option<String>,
    },
    FaceAngle {
        faces: [R; 2],
        text: Option<String>,
    },
    Length {
        at: LengthAt<R>,
        dimension: Option<f64>,
        text: Option<String>,
    },
}

impl<R> Body<R> {
    /// `withRefs`: each ref put through `to`.
    fn with_refs<S>(self, mut to: impl FnMut(R) -> S) -> Body<S> {
        match self {
            Body::Name { at, text, leader } => Body::Name {
                at: to(at),
                text,
                leader,
            },
            Body::Point { at, text, leader } => Body::Point {
                at: to(at),
                text,
                leader,
            },
            Body::Text { at, text } => Body::Text { at: to(at), text },
            Body::Shade { at } => Body::Shade {
                at: at.into_iter().map(to).collect(),
            },
            Body::Section {
                at,
                shaded,
                measure,
                text,
            } => Body::Section {
                at: to(at),
                shaded,
                measure,
                text,
            },
            Body::SectionLabel { at, base, text } => Body::SectionLabel {
                at: at.into_iter().map(to).collect(),
                base,
                text,
            },
            Body::Segment { pen, from, to: end } => Body::Segment {
                pen,
                from: to(from),
                to: to(end),
            },
            Body::PlaneAngle { at, text } => Body::PlaneAngle {
                at: at.map(to),
                text,
            },
            Body::Angle { at, text } => Body::Angle {
                at: at.map(to),
                text,
            },
            Body::LineFace { face, line, text } => Body::LineFace {
                face: to(face),
                line: line.map(to),
                text,
            },
            Body::FaceAngle { faces, text } => Body::FaceAngle {
                faces: faces.map(to),
                text,
            },
            Body::Length {
                at,
                text,
                dimension,
            } => Body::Length {
                dimension,
                at: match at {
                    LengthAt::On(at) => LengthAt::On(to(at)),
                    LengthAt::Segment(id) => LengthAt::Segment(id),
                },
                text,
            },
        }
    }
}

/// A mark as stored (`SolidMark`): the parts it stands on, by id with the
/// kind each was made on, and its refs by their place in `on`.
#[derive(Clone, Debug, PartialEq)]
pub struct Mark {
    pub arc_scale: f64,
    pub label_distance: f64,
    pub label_offset: Option<[f64; 2]>,
    pub size: Option<f64>,
    pub id: String,
    pub on: Vec<(String, String)>,
    pub body: Body<Ref<f64>>,
}

/// A placed mark (`PlacedMark`): its refs on the form's parts.
#[derive(Clone, Debug, PartialEq)]
pub struct Placed {
    pub arc_scale: f64,
    pub label_distance: f64,
    pub label_offset: Option<[f64; 2]>,
    pub size: Option<f64>,
    pub id: String,
    pub body: Body<Ref<Option<usize>>>,
}

/// A stored mark's fields, read as the drawing reads them: each key its type
/// says, wrong or missing ones refused (the editor would fail to draw them);
/// other keys are not read.
struct Fields<'a> {
    map: &'a HashMap<String, Any>,
    what: &'a str,
}

impl<'a> Fields<'a> {
    fn wrong(&self) -> Refusal {
        Refusal::Board(self.what.to_owned())
    }

    fn get(&self, key: &str) -> Option<&'a Any> {
        self.map.get(key)
    }

    fn number(&self, key: &str) -> Result<f64, Refusal> {
        self.get(key).and_then(number).ok_or_else(|| self.wrong())
    }

    fn pen(&self) -> Result<SegmentPen, Refusal> {
        let style = match self.get("style") {
            None => None,
            Some(Any::String(value)) => match value.as_ref() {
                "auto" => None,
                "solid" => Some(Style::Solid),
                "dashed" => Some(Style::Dashed),
                "dotted" => Some(Style::Dotted),
                _ => return Err(self.wrong()),
            },
            _ => return Err(self.wrong()),
        };
        let level = |key: &str, absent: u8| {
            if !self.has(key) {
                return Ok(absent);
            }
            match self.number(key)? {
                1.0 => Ok(1),
                2.0 => Ok(2),
                3.0 => Ok(3),
                _ => Err(self.wrong()),
            }
        };
        Ok(SegmentPen {
            style,
            weight: level("weight", 2)?,
            parallel: level("parallel", 0)?,
            ticks: level("ticks", 0)?,
        })
    }

    fn pair(&self, key: &str) -> Result<[f64; 2], Refusal> {
        match self.get(key) {
            Some(Any::Array(pair)) => match pair.as_ref() {
                [a, b] => Ok([
                    number(a).ok_or_else(|| self.wrong())?,
                    number(b).ok_or_else(|| self.wrong())?,
                ]),
                _ => Err(self.wrong()),
            },
            _ => Err(self.wrong()),
        }
    }

    fn string(&self, key: &str) -> Result<String, Refusal> {
        match self.get(key) {
            Some(Any::String(text)) => Ok(text.to_string()),
            _ => Err(self.wrong()),
        }
    }

    /// A label's text: absent or null draws none (or a corner's letter).
    fn text(&self) -> Result<Option<String>, Refusal> {
        match self.get("text") {
            None | Some(Any::Null | Any::Undefined) => Ok(None),
            Some(Any::String(text)) => Ok(Some(text.to_string())),
            Some(_) => Err(self.wrong()),
        }
    }

    fn bounded_text(&self) -> Result<Option<String>, Refusal> {
        match self.get("text") {
            None => Ok(None),
            Some(Any::String(text))
                if !text.is_empty()
                    && text.encode_utf16().count()
                        <= board_catalog::limits::SOLID_TEXT_MAX as usize =>
            {
                Ok(Some(text.to_string()))
            }
            _ => Err(self.wrong()),
        }
    }

    fn inner(&self, value: Option<&'a Any>) -> Result<Fields<'a>, Refusal> {
        match value {
            Some(Any::Map(map)) => Ok(Fields {
                map,
                what: self.what,
            }),
            _ => Err(self.wrong()),
        }
    }

    fn list(&self, key: &str, n: usize) -> Result<Vec<Fields<'a>>, Refusal> {
        match self.get(key) {
            Some(Any::Array(items)) if items.len() == n => {
                items.iter().map(|item| self.inner(Some(item))).collect()
            }
            _ => Err(self.wrong()),
        }
    }

    fn has(&self, key: &str) -> bool {
        self.map.contains_key(key)
    }

    /// A `CornerRef`.
    fn corner(&self) -> Result<Ref<f64>, Refusal> {
        Ok(Ref {
            part: self.number("part")?,
            at: At::Corner(self.number("corner")?),
        })
    }

    /// A `FaceRef`.
    fn face(&self) -> Result<Ref<f64>, Refusal> {
        Ok(Ref {
            part: self.number("part")?,
            at: At::Face(self.number("face")?),
        })
    }

    /// A `PointRef`, told apart by its keys as `pointOf` does.
    fn point(&self) -> Result<Ref<f64>, Refusal> {
        let part = self.number("part")?;
        let at = if self.has("corner") {
            At::Corner(self.number("corner")?)
        } else if self.has("edge") {
            At::Edge(self.pair("edge")?, self.number("t")?)
        } else if self.has("segment") {
            let id = self.string("segment")?;
            if self.has("other") {
                At::Crossing(id, self.string("other")?)
            } else if self.has("plane") {
                At::Through(id, self.number("plane")?)
            } else {
                let t = self.number("t")?;
                if !(0.0..=1.0).contains(&t) {
                    return Err(self.wrong());
                }
                At::Along(id, t)
            }
        } else {
            At::Spot(self.number("face")?, self.number("u")?, self.number("v")?)
        };
        Ok(Ref { part, at })
    }

    /// Free text uses the card frame. Attached text uses exactly one edge
    /// or face of its owner, with the same bounds as a point on that part.
    fn label_at(&self, owner: Kind) -> Result<Ref<f64>, Refusal> {
        let part = self.number("part")?;
        if part != 0.0 {
            return Err(self.wrong());
        }
        let at = if self.has("x") {
            let (x, y) = (self.number("x")?, self.number("y")?);
            if self.map.len() != 3 || !(0.0..=1.0).contains(&x) || !(0.0..=1.0).contains(&y) {
                return Err(self.wrong());
            }
            At::Free([x, y])
        } else {
            let (corners, faces) = if owner == Kind::Surface {
                (
                    board_catalog::limits::SOLID_VERTICES_MAX as usize,
                    board_catalog::limits::SOLID_FACES_MAX as usize,
                )
            } else {
                (8, 6)
            };
            match self.point()?.at {
                edge @ At::Edge([a, b], t)
                    if self.map.len() == 3
                        && a != b
                        && [a, b]
                            .iter()
                            .all(|&n| index(n).is_some_and(|i| i < corners))
                        && (0.0..=1.0).contains(&t) =>
                {
                    edge
                }
                face @ At::Spot(f, u, v)
                    if self.map.len() == 4
                        && index(f).is_some_and(|i| i < faces)
                        && (-1.0..=1.0).contains(&u)
                        && (-1.0..=1.0).contains(&v) =>
                {
                    face
                }
                _ => return Err(self.wrong()),
            }
        };
        Ok(Ref { part, at })
    }

    /// A `LengthAt`.
    fn length_at(&self) -> Result<LengthAt<Ref<f64>>, Refusal> {
        if self.has("segment") {
            return Ok(LengthAt::Segment(self.string("segment")?));
        }
        let part = self.number("part")?;
        let at = if self.has("side") {
            match self.string("side")?.as_str() {
                "left" => At::Side(Side::Left),
                "right" => At::Side(Side::Right),
                _ => return Err(self.wrong()),
            }
        } else {
            At::LengthEdge(self.pair("edge")?)
        };
        Ok(LengthAt::On(Ref { part, at }))
    }
}

/// A stored mark, by its type's keys.
pub fn read_mark(map: &HashMap<String, Any>, what: &str) -> Result<Mark, Refusal> {
    let f = Fields { map, what };
    let id = f.string("id")?;
    let kind = f.string("type")?;
    let on = match f.get("on") {
        Some(Any::Array(parts)) => parts
            .iter()
            .map(|part| {
                let part = f.inner(Some(part))?;
                if matches!(kind.as_str(), "section" | "sectionLabel" | "text")
                    && part.map.len() != 2
                {
                    return Err(f.wrong());
                }
                Ok((part.string("id")?, part.string("kind")?))
            })
            .collect::<Result<Vec<_>, Refusal>>()?,
        _ => return Err(f.wrong()),
    };
    let leader = match f.get("leader") {
        None => false,
        Some(Any::Bool(value)) if matches!(kind.as_str(), "point" | "name") => *value,
        _ => return Err(f.wrong()),
    };
    if kind != "segment" && f.has("ticks") {
        return Err(f.wrong());
    }
    let size = if f.has("size") {
        let n = f.number("size")?;
        if n.fract() != 0.0
            || matches!(kind.as_str(), "segment" | "shade")
            || (kind == "section" && !f.has("measure"))
            || !(board_catalog::limits::TEXT_SIZE_MIN as f64
                ..=board_catalog::limits::TEXT_SIZE_MAX as f64)
                .contains(&n)
        {
            return Err(f.wrong());
        }
        Some(n)
    } else {
        None
    };
    let label_offset = if f.has("labelOffset") {
        let offset = f.pair("labelOffset")?;
        let reach = board_catalog::limits::LABEL_OFFSET_MAX as f64;
        if offset.iter().any(|n| !(-reach..=reach).contains(n))
            || matches!(kind.as_str(), "segment" | "shade")
            || (kind == "section" && !f.has("measure"))
            || (kind == "text" && f.inner(f.get("at"))?.has("x"))
        {
            return Err(f.wrong());
        }
        Some(offset)
    } else {
        None
    };
    let scale = |key: &str| {
        if !f.has(key) {
            return Ok(1.0);
        }
        let value = f.number(key)?;
        if matches!(
            kind.as_str(),
            "angle" | "planeAngle" | "faceAngle" | "lineFace"
        ) && board_catalog::ANGLE_SCALES.contains(&value)
        {
            Ok(value)
        } else {
            Err(f.wrong())
        }
    };
    let arc_scale = scale("arcScale")?;
    let label_distance = scale("labelDistance")?;
    let fields = map.len()
        - usize::from(f.has("arcScale"))
        - usize::from(f.has("labelDistance"))
        - usize::from(size.is_some())
        - usize::from(label_offset.is_some());
    let text = || f.text();
    let body = match kind.as_str() {
        "name" => Body::Name {
            leader,
            at: f.inner(f.get("at"))?.corner()?,
            text: text()?,
        },
        "point" => Body::Point {
            leader,
            at: f.inner(f.get("at"))?.point()?,
            text: text()?,
        },
        "text" => {
            let [(_, kind)] = on.as_slice() else {
                return Err(f.wrong());
            };
            if fields != 5 {
                return Err(f.wrong());
            }
            let owner = Kind::of(kind).ok_or_else(|| f.wrong())?;
            Body::Text {
                at: f.inner(f.get("at"))?.label_at(owner)?,
                text: f.bounded_text()?.ok_or_else(|| f.wrong())?,
            }
        }
        "shade" | "sectionLabel" => {
            let Some(Any::Array(at)) = f.get("at") else {
                return Err(f.wrong());
            };
            if !(3..=board_catalog::limits::SOLID_FACE_CORNERS_MAX as usize).contains(&at.len()) {
                return Err(f.wrong());
            }
            let at: Vec<_> = at
                .iter()
                .map(|item| f.inner(Some(item))?.point())
                .collect::<Result<_, _>>()?;
            if kind == "shade" {
                Body::Shade { at }
            } else {
                let [(_, owner)] = on.as_slice() else {
                    return Err(f.wrong());
                };
                if !matches!(
                    owner.as_str(),
                    "surface"
                        | "cube"
                        | "cuboid"
                        | "prism"
                        | "pyramid"
                        | "triangularPyramid"
                        | "rectangularPyramid"
                ) || at.iter().any(|r| r.part != 0.0)
                {
                    return Err(f.wrong());
                }
                let base = match f.string("measure")?.as_str() {
                    "area" => None,
                    "distance" => {
                        let base = f.number("base")?;
                        let max = if owner == "surface" {
                            board_catalog::limits::SOLID_FACES_MAX as f64
                        } else {
                            6.0
                        };
                        if base.fract() != 0.0 || !(0.0..max).contains(&base) {
                            return Err(f.wrong());
                        }
                        Some(base)
                    }
                    _ => return Err(f.wrong()),
                };
                let text = f.bounded_text()?;
                if fields != 5 + usize::from(base.is_some()) + usize::from(text.is_some()) {
                    return Err(f.wrong());
                }
                Body::SectionLabel { at, base, text }
            }
        }
        "section" => {
            let Some(Any::Bool(shaded)) = f.get("shaded") else {
                return Err(f.wrong());
            };
            let at = f.inner(f.get("at"))?;
            let part = at.number("part")?;
            let t = at.number("t")?;
            let tilt = at.number("tilt")?;
            let bearing = at.number("bearing")?;
            let [(_, owner)] = on.as_slice() else {
                return Err(f.wrong());
            };
            let circular = tilt == 0.0 || matches!(owner.as_str(), "sphere" | "hemisphere");
            let measure = if f.has("measure") {
                Some(match f.string("measure")?.as_str() {
                    "radius" if circular => Measure::Radius,
                    "diameter" if circular => Measure::Diameter,
                    "slant" if tilt == 0.0 && matches!(owner.as_str(), "cone" | "frustum") => {
                        Measure::Slant
                    }
                    "distance" => Measure::Distance,
                    "area" => Measure::Area,
                    _ => return Err(f.wrong()),
                })
            } else {
                None
            };
            let text = f.bounded_text()?;
            if fields != 5 + usize::from(measure.is_some()) + usize::from(text.is_some())
                || (text.is_some() && measure.is_none())
                || !matches!(
                    owner.as_str(),
                    "cylinder" | "cone" | "frustum" | "sphere" | "hemisphere"
                )
                || at.map.len() != 4
                || part != 0.0
                || !(t > 0.0 && t < 1.0)
                || !(0.0..=90.0).contains(&tilt)
                || !(-180.0..=180.0).contains(&bearing)
            {
                return Err(f.wrong());
            }
            Body::Section {
                at: Ref {
                    part,
                    at: At::Section { t, tilt, bearing },
                },
                shaded: *shaded,
                measure,
                text,
            }
        }
        "segment" => Body::Segment {
            pen: f.pen()?,
            from: f.inner(f.get("from"))?.point()?,
            to: f.inner(f.get("to"))?.point()?,
        },
        "planeAngle" => {
            let at = f.list("at", 4)?;
            Body::PlaneAngle {
                at: [
                    at[0].point()?,
                    at[1].point()?,
                    at[2].point()?,
                    at[3].point()?,
                ],
                text: text()?,
            }
        }
        "angle" => {
            let at = f.list("at", 3)?;
            Body::Angle {
                at: [at[0].point()?, at[1].point()?, at[2].point()?],
                text: text()?,
            }
        }
        "lineFace" => {
            let line = f.list("line", 2)?;
            Body::LineFace {
                face: f.inner(f.get("face"))?.face()?,
                line: [line[0].point()?, line[1].point()?],
                text: text()?,
            }
        }
        "faceAngle" => {
            let faces = f.list("faces", 2)?;
            Body::FaceAngle {
                faces: [faces[0].face()?, faces[1].face()?],
                text: text()?,
            }
        }
        "length" => Body::Length {
            dimension: if f.has("dimension") {
                let level = f.number("dimension")?;
                if !matches!(level.abs(), 1.0 | 2.0 | 3.0) {
                    return Err(f.wrong());
                }
                Some(level)
            } else {
                None
            },
            at: f.inner(f.get("at"))?.length_at()?,
            text: text()?,
        },
        _ => return Err(f.wrong()),
    };
    Ok(Mark {
        arc_scale,
        label_distance,
        id,
        on,
        body,
        size,
        label_offset,
    })
}

/// A stored number as an array index: none unless a whole number from 0, as
/// `array[n]` finds nothing otherwise.
pub fn index(n: f64) -> Option<usize> {
    (n >= 0.0 && n.fract() == 0.0).then_some(n as usize)
}

/// `across`: a ref on the face where a part of kind `below` meets the part
/// stacked on it, moved across that face (`up` from the lower part's top to
/// the upper part's bottom, or back down); None for a ref off the face.
fn across(below: Kind, at: At, up: bool) -> Option<At> {
    let face = top_face_of(below)?;
    match at {
        At::Spot(f, u, v) => {
            (f == if up { 1.0 } else { 0.0 }).then_some(At::Spot(if up { 0.0 } else { 1.0 }, u, v))
        }
        At::Face(f) => {
            (f == if up { 1.0 } else { 0.0 }).then_some(At::Face(if up { 0.0 } else { 1.0 }))
        }
        _ if face != TopFace::Square => None,
        at => {
            let on_it = |corner: f64| if up { corner >= 4.0 } else { corner < 4.0 };
            let shift = if up { -4.0 } else { 4.0 };
            match at {
                At::Corner(c) => on_it(c).then_some(At::Corner(c + shift)),
                At::Edge([a, b], t) => {
                    (on_it(a) && on_it(b)).then_some(At::Edge([a + shift, b + shift], t))
                }
                At::LengthEdge([a, b]) => {
                    (on_it(a) && on_it(b)).then_some(At::LengthEdge([a + shift, b + shift]))
                }
                _ => None,
            }
        }
    }
}

/// `placedMarks`: each mark whose parts are all there with the kinds it was
/// made on, its refs put on the form's parts; a place on a stacked part's
/// bottom is put on the same place on the top of the part below.
pub fn placed_marks(form: &[Part], marks: &[Mark]) -> Vec<Placed> {
    // A later part with the same id wins, as a Map built in order keeps it.
    let mut at: HashMap<&str, usize> = HashMap::new();
    for (index, part) in form.iter().enumerate() {
        at.insert(part.id.as_str(), index);
    }
    marks
        .iter()
        .filter_map(|mark| {
            let parts = mark
                .on
                .iter()
                .map(|(id, kind)| {
                    at.get(id.as_str())
                        .copied()
                        .filter(|&index| Kind::of(kind) == Some(form[index].kind))
                })
                .collect::<Option<Vec<usize>>>()?;
            let body = mark.body.clone().with_refs(|stored: Ref<f64>| {
                let part = index(stored.part).and_then(|i| parts.get(i).copied());
                let down = part.filter(|&p| p > 0).and_then(|p| {
                    across(form[p - 1].kind, stored.at.clone(), false).map(|at| (p, at))
                });
                match down {
                    Some((p, at)) => Ref {
                        part: Some(p - 1),
                        at,
                    },
                    None => Ref {
                        part,
                        at: stored.at,
                    },
                }
            });
            Some(Placed {
                arc_scale: mark.arc_scale,
                label_distance: mark.label_distance,
                size: mark.size,
                label_offset: mark.label_offset,
                id: mark.id.clone(),
                body,
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn any(json: &str) -> Any {
        Any::from_json(json).unwrap()
    }

    #[test]
    fn a_form_holds_exactly_its_sizes() {
        let form = read_form(
            Some(&any(
                r#"[{"id":"a","kind":"cylinder","r":2.5,"h":6},{"id":"b","kind":"cone","h":4}]"#,
            )),
            "solid s",
        )
        .unwrap();
        assert_eq!(form.len(), 2);
        assert_eq!(
            (form[0].r, form[0].h, form[1].h),
            (Some(2.5), Some(6.0), Some(4.0))
        );
        let refused = |json: &str| read_form(Some(&any(json)), "solid s").is_err();
        // A cone can't stand on a cube, a cube holds no `w`, and a top holds
        // its height alone.
        assert!(refused(
            r#"[{"id":"a","kind":"cube","a":4},{"id":"b","kind":"cone","h":4}]"#
        ));
        assert!(refused(r#"[{"id":"a","kind":"cube","a":4,"w":2}]"#));
        assert!(refused(
            r#"[{"id":"a","kind":"cube","a":4},{"id":"b","kind":"cuboid","h":4,"w":1}]"#
        ));
        assert!(refused(r#"[{"id":"a","kind":"cube","a":0}]"#));
        assert!(refused("[]"));
    }

    #[test]
    fn a_place_on_a_stacked_bottom_is_put_on_the_top_below() {
        let form = read_form(
            Some(&any(
                r#"[{"id":"a","kind":"cuboid","w":6,"d":4,"h":3},{"id":"b","kind":"pyramid","h":4}]"#,
            )),
            "solid s",
        )
        .unwrap();
        let mark = read_mark(
            &match any(
                r#"{"id":"m","type":"segment","on":[{"id":"b","kind":"pyramid"}],
                    "from":{"part":0,"corner":4},"to":{"part":0,"corner":1}}"#,
            ) {
                Any::Map(map) => (*map).clone(),
                _ => unreachable!(),
            },
            "mark",
        )
        .unwrap();
        let placed = placed_marks(&form, std::slice::from_ref(&mark));
        // The apex stays on the pyramid; its bottom corner 1 is the cuboid's 5.
        assert_eq!(
            placed[0].body,
            Body::Segment {
                pen: SegmentPen {
                    style: None,
                    weight: 2,
                    parallel: 0,
                    ticks: 0,
                },
                from: Ref {
                    part: Some(1),
                    at: At::Corner(4.0)
                },
                to: Ref {
                    part: Some(0),
                    at: At::Corner(5.0)
                },
            }
        );
        // Made on another kind, it waits for a change back.
        let other = Mark {
            on: vec![("b".into(), "cuboid".into())],
            ..mark
        };
        assert!(placed_marks(&form, &[other]).is_empty());
    }
}
