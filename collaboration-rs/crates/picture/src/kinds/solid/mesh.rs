//! A solid's geometry from its stored parts (`solid/mesh.ts`): every part
//! bottom up, each stacked part built on the top face of the one below
//! (sharing its corners or rim), the faces two parts share marked inside,
//! and the whole centred on its middle; and the points marks stand on,
//! resolved where they are stored. The editor's own queries (`catch.ts`)
//! are not ported: the card's drawing never asks them.

use std::collections::{HashMap, HashSet};

use super::super::js;
use super::form::{At, Body, Kind, Part, Placed, Ref, index};

pub type V2 = [f64; 2];
pub type V3 = [f64; 3];

// `sub`, `add`, `mul`, `dot`, `cross` and `lerp`, as `mesh.ts` has them.
pub fn sub(a: V3, b: V3) -> V3 {
    [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}
pub fn add(a: V3, b: V3) -> V3 {
    [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
}
pub fn mul(a: V3, k: f64) -> V3 {
    [a[0] * k, a[1] * k, a[2] * k]
}
pub fn dot(a: V3, b: V3) -> f64 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}
pub fn cross(a: V3, b: V3) -> V3 {
    [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ]
}
/// `length3`: `Math.hypot` of the three.
pub fn length3(a: V3) -> f64 {
    js::hypot_of(&a)
}
/// `unit`: times the reciprocal of its length (1 for none), as the TS does.
pub fn unit(a: V3) -> V3 {
    let length = length3(a);
    mul(
        a,
        1.0 / if length == 0.0 || length.is_nan() {
            1.0
        } else {
            length
        },
    )
}
/// `mean`: the sum in order, times the reciprocal of the count.
pub fn mean(points: impl IntoIterator<Item = V3>) -> V3 {
    let mut sum = [0.0; 3];
    let mut n = 0usize;
    for p in points {
        sum = add(sum, p);
        n += 1;
    }
    mul(sum, 1.0 / n.max(1) as f64)
}
pub fn lerp(a: V3, b: V3, t: f64) -> V3 {
    add(a, mul(sub(b, a), t))
}

/// How near counts as the same place, in a solid's units (`EPS`).
pub const EPS: f64 = 1e-6;
/// `samePlace`.
pub fn same_place(a: V3, b: V3) -> bool {
    length3(sub(a, b)) < EPS
}

/// Sides of a round part's rims (`RIM`).
const RIM: usize = 48;
/// Corner letters, O and V kept for centres and apexes (`LETTERS`).
const LETTERS: &[&str] = &[
    "A", "B", "C", "D", "E", "F", "G", "H", "I", "J", "K", "L", "M", "N", "P", "Q", "R", "S", "T",
    "U", "W", "X", "Y", "Z",
];

/// One face of the mesh (`MeshFace`): a polygon (a disc as its rim), a strip
/// of a round side, or a two-corner strip of a dome's edge.
#[derive(Clone, Debug)]
pub struct MeshFace {
    pub corners: Vec<usize>,
    pub internal: bool,
    /// Outward, unturned.
    pub normal: V3,
    pub part: usize,
}

/// A flat face marks may stand on (`Flat`): a polygon, or a disc (`radius`).
#[derive(Clone, Debug)]
pub struct Flat {
    frame: Option<Frame>,
    /// A vertex at its middle.
    pub centre: usize,
    pub corners: Vec<usize>,
    pub face: usize,
    pub radius: Option<f64>,
}

/// A dome's or ball's middle vertex and radius.
#[derive(Clone, Copy, Debug)]
pub struct Round {
    pub centre: usize,
    pub r: f64,
}

/// A round side: radius at its bottom and top and their heights.
#[derive(Clone, Copy, Debug)]
pub struct Side {
    pub r0: f64,
    pub r1: f64,
    pub y0: f64,
    pub y1: f64,
}

/// `PartShape`.
#[derive(Clone, Debug)]
pub struct PartShape {
    /// Its own corner indices' vertices.
    pub corners: Vec<usize>,
    pub dome: Option<Round>,
    pub ball: Option<Round>,
    /// Straight edges by its own corner indices.
    pub edges: Vec<[usize; 2]>,
    /// Its flat faces' indices in `flats`.
    pub flats: Vec<usize>,
    /// Straight lines up a round side, bottom rim vertex to top or apex.
    pub generators: Vec<[usize; 2]>,
    pub kind: Kind,
    pub side: Option<Side>,
}

/// An edge of the mesh with the faces beside it, inside ones left out.
#[derive(Clone, Debug)]
pub struct Edge {
    pub a: usize,
    pub b: usize,
    pub faces: Vec<usize>,
}

/// A named corner: its default letter and first ref.
#[derive(Clone, Debug)]
pub struct Corner {
    pub letter: &'static str,
    pub part: usize,
    pub corner: usize,
    pub vertex: usize,
}

/// `Solid`. Its edges are kept in the order the TS's Map holds them.
#[derive(Clone, Debug)]
pub struct Solid {
    segments: HashMap<String, [V3; 2]>,
    pub corners: Vec<Corner>,
    pub discarded: Vec<[usize; 2]>,
    pub edges: Vec<Edge>,
    edge_at: HashMap<(usize, usize), usize>,
    pub faces: Vec<MeshFace>,
    pub flats: Vec<Flat>,
    pub parts: Vec<PartShape>,
    pub smooth: HashSet<(usize, usize)>,
    pub vertices: Vec<V3>,
}

/// `edgeKey`.
pub fn edge_key(a: usize, b: usize) -> (usize, usize) {
    (a.min(b), a.max(b))
}

impl Solid {
    /// `edges.get(edgeKey(a, b))`.
    pub fn edge(&self, a: usize, b: usize) -> Option<&Edge> {
        self.edge_at.get(&edge_key(a, b)).map(|&i| &self.edges[i])
    }
}

/// The top face the next part stands on.
#[derive(Clone)]
struct Under {
    face: usize,
    ids: Vec<usize>,
    r: f64,
    y: f64,
}

struct Disc {
    ids: Vec<usize>,
    r: f64,
    up: bool,
    y: f64,
}

/// A round side's top: a rim, or a cone's apex.
enum Top<'a> {
    Rim(&'a [usize]),
    Apex(usize),
}

/// `at` in `build`: a new vertex's index.
fn at(vertices: &mut Vec<V3>, p: V3) -> usize {
    vertices.push(p);
    vertices.len() - 1
}

/// `ring` in `build`: a rim of `RIM` vertices.
fn ring(vertices: &mut Vec<V3>, y: f64, r: f64) -> Vec<usize> {
    (0..RIM)
        .map(|i| {
            let t = (i as f64 / RIM as f64) * std::f64::consts::PI * 2.0;
            at(vertices, [r * t.cos(), y, r * t.sin()])
        })
        .collect()
}

/// `square` in `build`: a box's bottom corners.
fn square(vertices: &mut Vec<V3>, y0: f64, w: f64, d: f64) -> Vec<usize> {
    [
        [-w / 2.0, d / 2.0],
        [w / 2.0, d / 2.0],
        [w / 2.0, -d / 2.0],
        [-w / 2.0, -d / 2.0],
    ]
    .into_iter()
    .map(|[x, z]| at(vertices, [x, y0, z]))
    .collect()
}

/// A stored size, NaN where the part holds none (as `undefined` reads).
fn size(value: Option<f64>) -> f64 {
    value.unwrap_or(f64::NAN)
}

/// `solidOf` (`build`): the solid a form builds.
pub fn build(form: &[Part]) -> Solid {
    let mut discarded = Vec::new();
    let mut vertices: Vec<V3> = Vec::new();
    let mut faces: Vec<MeshFace> = Vec::new();
    let mut flats: Vec<Flat> = Vec::new();
    let mut parts: Vec<PartShape> = Vec::new();
    let mut smooth: HashSet<(usize, usize)> = HashSet::new();
    let mut under: Option<Under> = None;

    for (index, part) in form.iter().enumerate() {
        let stacked = if index > 0 { under.clone() } else { None };
        let y0 = under.as_ref().map_or(0.0, |u| u.y);
        let mut shape = PartShape {
            ball: None,
            corners: Vec::new(),
            dome: None,
            edges: Vec::new(),
            flats: Vec::new(),
            generators: Vec::new(),
            kind: part.kind,
            side: None,
        };
        // Polygons by vertex ids, outward by the part's middle.
        let mut polygons: Vec<Vec<usize>> = Vec::new();
        let mut discs: Vec<Disc> = Vec::new();
        let mut next: Option<Under> = None;
        let mut bottom_flat: Option<usize> = None;

        // A round side between two rims (or a rim and an apex), in strips.
        let mut round_side = |shape: &mut PartShape, bottom: &[usize], top: Top| {
            for i in 0..RIM {
                let j = (i + 1) % RIM;
                let up = match top {
                    Top::Apex(apex) => apex,
                    Top::Rim(rim) => rim[i],
                };
                shape.generators.push([bottom[i], up]);
                smooth.insert(edge_key(bottom[i], up));
                faces.push(MeshFace {
                    corners: match top {
                        Top::Apex(apex) => vec![bottom[i], bottom[j], apex],
                        Top::Rim(rim) => vec![bottom[i], bottom[j], rim[j], rim[i]],
                    },
                    internal: false,
                    normal: [0.0; 3],
                    part: index,
                });
            }
        };

        match part.kind {
            Kind::Cube | Kind::Cuboid => {
                let (bottom, h) = if let Some(a) = part.a {
                    (square(&mut vertices, y0, a, a), a)
                } else if let Some(w) = part.w {
                    (square(&mut vertices, y0, w, size(part.d)), size(part.h))
                } else {
                    (
                        stacked.as_ref().map(|s| s.ids.clone()).unwrap_or_default(),
                        size(part.h),
                    )
                };
                // `box`.
                let top: Vec<usize> = bottom
                    .iter()
                    .map(|&id| {
                        let p = add(vertices[id], [0.0, h, 0.0]);
                        at(&mut vertices, p)
                    })
                    .collect();
                shape.corners = bottom.iter().chain(&top).copied().collect();
                let c = &shape.corners;
                polygons.extend([
                    vec![c[0], c[1], c[2], c[3]],
                    vec![c[4], c[5], c[6], c[7]],
                    vec![c[0], c[1], c[5], c[4]],
                    vec![c[3], c[2], c[6], c[7]],
                    vec![c[0], c[3], c[7], c[4]],
                    vec![c[1], c[2], c[6], c[5]],
                ]);
                bottom_flat = Some(0);
                next = Some(Under {
                    face: 1,
                    ids: top,
                    r: 0.0,
                    y: y0 + h,
                });
            }
            Kind::Surface => {
                if let Some(surface) = &part.surface {
                    let centre = mean(surface.vertices.iter().copied());
                    shape.corners = surface
                        .vertices
                        .iter()
                        .map(|&p| at(&mut vertices, sub(p, centre)))
                        .collect();
                    for &[a, b] in &surface.discarded {
                        discarded.push([
                            at(&mut vertices, sub(a, centre)),
                            at(&mut vertices, sub(b, centre)),
                        ]);
                    }
                    polygons = surface
                        .faces
                        .iter()
                        .map(|face| face.iter().map(|&i| shape.corners[i]).collect())
                        .collect();
                }
            }
            Kind::Prism => {
                if let (Some(h), Some(l), w) = (part.h, part.l, size(part.w)) {
                    let end = [[-w / 2.0, 0.0], [w / 2.0, 0.0], [0.0, h]];
                    let near: Vec<usize> = end
                        .iter()
                        .map(|&[x, y]| at(&mut vertices, [x, y, l / 2.0]))
                        .collect();
                    let far: Vec<usize> = end
                        .iter()
                        .map(|&[x, y]| at(&mut vertices, [x, y, -l / 2.0]))
                        .collect();
                    shape.corners = near.into_iter().chain(far).collect();
                    let c = &shape.corners;
                    polygons.extend([
                        vec![c[0], c[1], c[2]],
                        vec![c[3], c[4], c[5]],
                        vec![c[0], c[1], c[4], c[3]],
                        vec![c[1], c[2], c[5], c[4]],
                        vec![c[2], c[0], c[3], c[5]],
                    ]);
                }
            }
            Kind::Pyramid | Kind::TriangularPyramid | Kind::RectangularPyramid => {
                let bottom = if let Some(s) = &stacked {
                    s.ids.clone()
                } else {
                    let w = size(part.w);
                    let d = part.d.unwrap_or(w);
                    if part.kind == Kind::TriangularPyramid {
                        vec![
                            at(&mut vertices, [-w / 2.0, y0, d / 2.0]),
                            at(&mut vertices, [w / 2.0, y0, d / 2.0]),
                            at(&mut vertices, [0.0, y0, -d / 2.0]),
                        ]
                    } else {
                        square(&mut vertices, y0, w, d)
                    }
                };
                let middle = mean(bottom.iter().map(|&id| vertices[id]));
                let apex = at(&mut vertices, add(middle, [0.0, size(part.h), 0.0]));
                shape.corners = bottom.iter().copied().chain([apex]).collect();
                polygons.push(bottom.clone());
                for (i, &a) in bottom.iter().enumerate() {
                    polygons.push(vec![a, bottom[(i + 1) % bottom.len()], apex]);
                }
                bottom_flat = Some(0);
            }
            Kind::Cylinder | Kind::Frustum => {
                if let Some(r) = part.r {
                    let top = if part.kind == Kind::Frustum {
                        size(part.t)
                    } else {
                        r
                    };
                    let h = size(part.h);
                    let bottom = ring(&mut vertices, y0, r);
                    let upper = ring(&mut vertices, y0 + h, top);
                    round_side(&mut shape, &bottom, Top::Rim(&upper));
                    discs.push(Disc {
                        ids: bottom,
                        r,
                        up: false,
                        y: y0,
                    });
                    discs.push(Disc {
                        ids: upper.clone(),
                        r: top,
                        up: true,
                        y: y0 + h,
                    });
                    shape.side = Some(Side {
                        r0: r,
                        r1: top,
                        y0,
                        y1: y0 + h,
                    });
                    bottom_flat = Some(0);
                    next = Some(Under {
                        face: 1,
                        ids: upper,
                        r: top,
                        y: y0 + h,
                    });
                }
            }
            Kind::Cone => {
                let r = match &stacked {
                    Some(s) => s.r,
                    None => part.r.unwrap_or(0.0),
                };
                let bottom = match &stacked {
                    Some(s) => s.ids.clone(),
                    None => ring(&mut vertices, y0, r),
                };
                let h = size(part.h);
                let apex = at(&mut vertices, [0.0, y0 + h, 0.0]);
                round_side(&mut shape, &bottom, Top::Apex(apex));
                discs.push(Disc {
                    ids: bottom,
                    r,
                    up: false,
                    y: y0,
                });
                shape.corners = vec![apex];
                shape.side = Some(Side {
                    r0: r,
                    r1: 0.0,
                    y0,
                    y1: y0 + h,
                });
                bottom_flat = Some(0);
            }
            Kind::Hemisphere => {
                let r = match &stacked {
                    Some(s) => s.r,
                    None => part.r.unwrap_or(0.0),
                };
                let bottom = match &stacked {
                    Some(s) => s.ids.clone(),
                    None => ring(&mut vertices, y0, r),
                };
                // Its dome beside each rim side, facing out level, for the
                // rim's look.
                for i in 0..RIM {
                    let t = ((i as f64 + 0.5) / RIM as f64) * std::f64::consts::PI * 2.0;
                    faces.push(MeshFace {
                        corners: vec![bottom[i], bottom[(i + 1) % RIM]],
                        internal: false,
                        normal: [t.cos(), 0.0, t.sin()],
                        part: index,
                    });
                }
                discs.push(Disc {
                    ids: bottom,
                    r,
                    up: false,
                    y: y0,
                });
                shape.dome = Some(Round {
                    centre: at(&mut vertices, [0.0, y0, 0.0]),
                    r,
                });
                bottom_flat = Some(0);
            }
            Kind::Sphere => {
                let r = size(part.r);
                let centre = at(&mut vertices, [0.0, r, 0.0]);
                shape.corners = vec![centre];
                shape.ball = Some(Round { centre, r });
            }
        }

        // Outward normals by the part's middle; a disc faces straight down
        // or up. `own` is a Set: each vertex once, where it first came.
        let mut own: Vec<usize> = Vec::new();
        let mut seen: HashSet<usize> = HashSet::new();
        let listed = shape
            .corners
            .iter()
            .chain(polygons.iter().flatten())
            .chain(discs.iter().flat_map(|disc| disc.ids.iter()))
            .chain(shape.generators.iter().flatten());
        for &id in listed {
            if seen.insert(id) {
                own.push(id);
            }
        }
        let middle = mean(own.iter().map(|&id| vertices[id]));
        for face in faces.iter_mut() {
            let length = length3(face.normal);
            if face.part != index || !(length == 0.0 || length.is_nan()) {
                continue;
            }
            let [a, b, c] = [0, 1, 2].map(|k| vertices[face.corners[k]]);
            let mut normal = cross(sub(b, a), sub(c, a));
            let centre = mean(face.corners.iter().map(|&id| vertices[id]));
            if dot(normal, sub(centre, middle)) < 0.0 {
                normal = mul(normal, -1.0);
            }
            face.normal = unit(normal);
        }
        let mut flat_at = |vertices: &mut Vec<V3>,
                           shape: &mut PartShape,
                           corners: Vec<usize>,
                           normal: V3,
                           centre: V3,
                           radius: Option<f64>| {
            faces.push(MeshFace {
                corners: corners.clone(),
                internal: false,
                normal,
                part: index,
            });
            let frame = (part.kind == Kind::Surface && corners.len() > 3).then(|| {
                surface_frame(
                    &corners.iter().map(|&i| vertices[i]).collect::<Vec<_>>(),
                    centre,
                )
            });
            flats.push(Flat {
                frame,
                centre: at(vertices, centre),
                corners,
                face: faces.len() - 1,
                radius,
            });
            shape.flats.push(flats.len() - 1);
        };
        for corners in &polygons {
            let points: Vec<V3> = corners.iter().map(|&id| vertices[id]).collect();
            let centre = mean(points.iter().copied());
            let mut normal = cross(sub(points[1], points[0]), sub(points[2], points[0]));
            if dot(normal, sub(centre, middle)) < 0.0 {
                normal = mul(normal, -1.0);
            }
            flat_at(
                &mut vertices,
                &mut shape,
                corners.clone(),
                unit(normal),
                centre,
                None,
            );
        }
        for disc in discs {
            flat_at(
                &mut vertices,
                &mut shape,
                disc.ids,
                [0.0, if disc.up { 1.0 } else { -1.0 }, 0.0],
                [0.0, disc.y, 0.0],
                Some(disc.r),
            );
        }
        for corners in &polygons {
            for (i, &a) in corners.iter().enumerate() {
                let b = corners[(i + 1) % corners.len()];
                let own_index = |id: usize| shape.corners.iter().position(|&c| c == id);
                let (Some(x), Some(y)) = (own_index(a), own_index(b)) else {
                    continue;
                };
                if !shape
                    .edges
                    .iter()
                    .any(|&[p, q]| edge_key(p, q) == edge_key(x, y))
                {
                    shape.edges.push([x, y]);
                }
            }
        }

        // A stacked part's bottom and the face it stands on are inside the
        // whole.
        if let (Some(stacked), Some(bottom)) = (&stacked, bottom_flat) {
            let face = flats[shape.flats[bottom]].face;
            faces[face].internal = true;
            faces[stacked.face].internal = true;
        }
        under = next.map(|next| Under {
            face: flats[shape.flats[next.face]].face,
            ..next
        });
        parts.push(shape);
    }

    // Centred on its middle: the box round its corners, rims, domes and
    // balls.
    let mut ys: Vec<f64> = vertices.iter().map(|p| p[1]).collect();
    for shape in &parts {
        if let Some(ball) = shape.ball {
            let c = vertices[ball.centre];
            ys.push(c[1] + ball.r);
            ys.push(c[1] + -ball.r);
        }
        if let Some(dome) = shape.dome {
            ys.push(vertices[dome.centre][1] + dome.r);
        }
    }
    let low = ys.iter().copied().fold(f64::INFINITY, js::min);
    let high = ys.iter().copied().fold(f64::NEG_INFINITY, js::max);
    let shift = (low + high) / 2.0;
    for p in &mut vertices {
        p[1] -= shift;
    }
    for flat in &mut flats {
        if let Some(frame) = &mut flat.frame {
            frame.first[1] -= shift;
        }
    }
    for shape in &mut parts {
        if let Some(side) = &mut shape.side {
            side.y0 -= shift;
            side.y1 -= shift;
        }
    }

    let mut edges: Vec<Edge> = Vec::new();
    let mut edge_at: HashMap<(usize, usize), usize> = HashMap::new();
    for (f, face) in faces.iter().enumerate() {
        let n = face.corners.len();
        for k in 0..if n == 2 { 1 } else { n } {
            let a = face.corners[k];
            let b = face.corners[(k + 1) % n];
            let i = *edge_at.entry(edge_key(a, b)).or_insert_with(|| {
                edges.push(Edge {
                    a,
                    b,
                    faces: Vec::new(),
                });
                edges.len() - 1
            });
            if !face.internal {
                edges[i].faces.push(f);
            }
        }
    }

    // As in panelJoins in mesh.ts, follow opposite edges across a closed
    // band of flat quads. Keep the boundaries and any open fold lines.
    if form.first().is_some_and(|part| part.kind == Kind::Surface) {
        let mut joins = HashSet::new();
        for (start, edge) in edges.iter().enumerate() {
            if joins.contains(&start) || edge.faces.len() != 2 {
                continue;
            }
            let mut path = HashSet::new();
            let mut key = start;
            let mut from = edge.faces[0];
            let normal = faces[from].normal;
            while !path.contains(&key) {
                let next = &edges[key];
                let [a, b] = next.faces.as_slice() else { break };
                from = if *a == from { *b } else { *a };
                let face = &faces[from];
                if face.corners.len() != 4 || length3(cross(normal, face.normal)) > EPS {
                    break;
                }
                path.insert(key);
                let mut opposite = face
                    .corners
                    .iter()
                    .copied()
                    .filter(|&i| i != next.a && i != next.b);
                let (Some(a), Some(b)) = (opposite.next(), opposite.next()) else {
                    break;
                };
                let Some(&i) = edge_at.get(&edge_key(a, b)) else {
                    break;
                };
                key = i;
                if key == start && from == edge.faces[0] {
                    joins.extend(path.iter().copied());
                }
            }
        }
        for i in joins {
            edges[i].faces.clear();
        }
    }

    let mut corners: Vec<Corner> = Vec::new();
    let mut named: HashSet<usize> = HashSet::new();
    let mut letter = 0;
    for (part, shape) in parts.iter().enumerate() {
        // A cone's apex, its only corner, takes no letter.
        if shape.kind == Kind::Cone {
            continue;
        }
        for (corner, &vertex) in shape.corners.iter().enumerate() {
            if !named.insert(vertex) {
                continue;
            }
            let text = if shape.kind == Kind::Sphere {
                "O"
            } else if matches!(
                shape.kind,
                Kind::Pyramid | Kind::TriangularPyramid | Kind::RectangularPyramid
            ) && corner + 1 == shape.corners.len()
            {
                "V"
            } else {
                letter += 1;
                LETTERS.get(letter - 1).copied().unwrap_or("")
            };
            corners.push(Corner {
                letter: text,
                part,
                corner,
                vertex,
            });
        }
    }

    Solid {
        segments: HashMap::new(),
        discarded,
        corners,
        edges,
        edge_at,
        faces,
        flats,
        parts,
        smooth,
        vertices,
    }
}

// ---------------------------------------------------------------- points

/// `flatOf`: a flat face by its part and index.
pub fn flat_of(solid: &Solid, part: Option<usize>, face: f64) -> Option<usize> {
    let shape = solid.parts.get(part?)?;
    shape.flats.get(index(face)?).copied()
}

/// `planeOf`: a flat's plane, its outward normal and a point on it.
pub fn plane_of(solid: &Solid, flat: &Flat) -> (V3, V3) {
    (solid.faces[flat.face].normal, solid.vertices[flat.centre])
}

#[derive(Clone, Debug)]
struct Frame {
    first: V3,
    u: V3,
    v: V3,
    centre: (f64, f64),
}
fn surface_frame(ps: &[V3], centre: V3) -> Frame {
    let a = ps[0];
    let x = unit(sub(ps[1], a));
    let y = unit(cross(cross(x, sub(ps[2], a)), x));
    let us = ps.iter().map(|&p| dot(x, sub(p, a)));
    let lo = us.clone().fold(f64::INFINITY, f64::min);
    let width = us.fold(f64::NEG_INFINITY, f64::max) - lo;
    let height = ps.iter().map(|&p| dot(y, sub(p, a))).fold(0.0, f64::max);
    let first = add(a, mul(x, lo));
    let d = sub(centre, first);
    Frame {
        first,
        u: mul(x, width),
        v: mul(y, height),
        centre: (dot(d, x) / width, dot(d, y) / height),
    }
}
fn contains(solid: &Solid, flat: &Flat, p: V3) -> bool {
    let Some(frame) = &flat.frame else {
        return true;
    };
    let normal = cross(frame.u, frame.v);
    flat.corners.iter().enumerate().all(|(i, &id)| {
        let a = solid.vertices[id];
        let b = solid.vertices[flat.corners[(i + 1) % flat.corners.len()]];
        dot(cross(sub(b, a), sub(p, a)), normal) >= -SLACK
    })
}

/// `sides`: a polygon's two sides from its first corner.
fn sides(solid: &Solid, flat: &Flat) -> (V3, V3, V3) {
    if let Some(f) = &flat.frame {
        return (f.first, f.u, f.v);
    }
    let c: Vec<V3> = flat.corners.iter().map(|&id| solid.vertices[id]).collect();
    let last = c[c.len() - 1];
    (c[0], sub(c[1], c[0]), sub(last, c[0]))
}

/// How far past its face's edge a place still counts as on it (`SLACK`).
const SLACK: f64 = 1e-6;

/// `inside`: whether a place lies on its face.
fn inside(flat: &Flat, u: f64, v: f64) -> bool {
    if flat.radius.is_some() {
        return u * u + v * v <= 1.0 + SLACK;
    }
    if u < -SLACK || v < -SLACK {
        return false;
    }
    if flat.corners.len() == 3 {
        u + v <= 1.0 + SLACK
    } else {
        u <= 1.0 + SLACK && v <= 1.0 + SLACK
    }
}

/// `onFlat`: a place on a flat face as a point, or None off it.
pub fn on_flat(solid: &Solid, flat: &Flat, u: f64, v: f64) -> Option<V3> {
    if !inside(flat, u, v) {
        return None;
    }
    if let Some(r) = flat.radius {
        return Some(add(solid.vertices[flat.centre], [u * r, 0.0, v * r]));
    }
    let (first, su, sv) = sides(solid, flat);
    let p = add(first, add(mul(su, u), mul(sv, v)));
    contains(solid, flat, p).then_some(p)
}

/// `placeOn`: a point on a flat face's plane as its place there, or None
/// off the face; one a hair past an edge is put back on it.
pub fn place_on(solid: &Solid, flat: &Flat, p: V3) -> Option<(f64, f64)> {
    let (normal, point) = plane_of(solid, flat);
    if dot(sub(p, point), normal).abs() > EPS {
        return None;
    }
    let (u, v) = match flat.radius {
        None => {
            let (first, su, sv) = sides(solid, flat);
            let d = sub(p, first);
            let (uu, uv, vv) = (dot(su, su), dot(su, sv), dot(sv, sv));
            let det = uu * vv - uv * uv;
            let det = if det == 0.0 || det.is_nan() { 1.0 } else { det };
            let (du, dv) = (dot(d, su), dot(d, sv));
            ((du * vv - dv * uv) / det, (dv * uu - du * uv) / det)
        }
        Some(r) => {
            let d = sub(p, solid.vertices[flat.centre]);
            (d[0] / r, d[2] / r)
        }
    };
    if !inside(flat, u, v) || !contains(solid, flat, p) {
        return None;
    }
    let least = if flat.radius.is_none() { 0.0 } else { -1.0 };
    let kept = |share: f64| js::max(least, js::min(1.0, share));
    Some((kept(u), kept(v)))
}

/// `centreOf`: a flat face's centre as a place there.
pub fn centre_of(flat: &Flat) -> (f64, f64) {
    if let Some(f) = &flat.frame {
        return f.centre;
    }
    match flat.radius {
        Some(_) => (0.0, 0.0),
        None if flat.corners.len() == 3 => (1.0 / 3.0, 1.0 / 3.0),
        None => (0.5, 0.5),
    }
}

// Each pass resolves at least one more dependency, independent of mark order.
// Cycles or missing sources simply have no coordinates.
pub fn bind_segments(solid: &mut Solid, marks: &[Placed]) {
    loop {
        let before = solid.segments.len();
        for m in marks {
            let Body::Segment { from, to, .. } = &m.body else {
                continue;
            };
            if solid.segments.contains_key(&m.id) {
                continue;
            }
            if let (Some(a), Some(b)) = (point_of(solid, from), point_of(solid, to))
                && !same_place(a, b)
            {
                solid.segments.insert(m.id.clone(), [a, b]);
            }
        }
        if before == solid.segments.len() {
            break;
        }
    }
}

fn intersection([a, b]: [V3; 2], [c, d]: [V3; 2]) -> Option<V3> {
    let (u, v) = (sub(b, a), sub(d, c));
    let n = cross(u, v);
    let den = dot(n, n);
    if den <= 1e-18 * dot(u, u) * dot(v, v) {
        return None;
    }
    let t = dot(cross(sub(c, a), v), n) / den;
    let s = dot(cross(sub(c, a), u), n) / den;
    if !(-1e-9..=1.0 + 1e-9).contains(&t) || !(-1e-9..=1.0 + 1e-9).contains(&s) {
        return None;
    }
    let p = lerp(a, b, t);
    same_place(p, lerp(c, d, s)).then_some(p)
}

/// `pointOf`: a placed point in the solid, or None where its part has no
/// such place.
pub fn point_of(solid: &Solid, r: &Ref<Option<usize>>) -> Option<V3> {
    let part = solid.parts.get(r.part?)?;
    match r.at {
        At::Corner(corner) => {
            let vertex = part.corners.get(index(corner)?)?;
            Some(solid.vertices[*vertex])
        }
        At::Edge([a, b], t) => {
            // One of its part's edges, either way round; then from `a`.
            let is = |p: usize, q: usize| p as f64 == a && q as f64 == b;
            if !part.edges.iter().any(|&[p, q]| is(p, q) || is(q, p)) {
                return None;
            }
            let [from, to] = [index(a)?, index(b)?].map(|corner| part.corners[corner]);
            Some(lerp(solid.vertices[from], solid.vertices[to], t))
        }
        At::Along(ref id, t) => {
            let [a, b] = *solid.segments.get(id)?;
            Some(lerp(a, b, t))
        }
        At::Crossing(ref id, ref other) => {
            intersection(*solid.segments.get(id)?, *solid.segments.get(other)?)
        }
        At::Through(ref id, face) => {
            let [a, b] = *solid.segments.get(id)?;
            let plane = &solid.flats[flat_of(solid, r.part, face)?];
            let (normal, point) = plane_of(solid, plane);
            let dir = sub(b, a);
            let den = dot(dir, normal);
            if den.abs() <= 1e-9 * length3(dir) {
                return None;
            }
            let hit = lerp(a, b, dot(sub(point, a), normal) / den);
            (length3(hit)
                <= 1e4
                    * solid
                        .vertices
                        .iter()
                        .copied()
                        .map(length3)
                        .fold(0.0, f64::max))
            .then_some(hit)
        }
        At::Spot(face, u, v) => {
            let flat = flat_of(solid, r.part, face)?;
            on_flat(solid, &solid.flats[flat], u, v)
        }
        At::Face(_) | At::LengthEdge(_) | At::Side(_) | At::Free(_) | At::Section { .. } => None,
    }
}

/// A side a point lies on: the part, and the angle round it (None at a
/// cone's apex, where every line up it meets).
#[derive(Clone, Copy, Debug)]
pub struct OnSide {
    pub angle: Option<f64>,
    pub part: usize,
}

/// `surfacesAt`: the flat faces a point is on, and the lines up a round
/// side through it.
fn surfaces_at(solid: &Solid, p: V3) -> (Vec<usize>, Vec<OnSide>) {
    let flats: Vec<usize> = solid
        .flats
        .iter()
        .enumerate()
        .filter(|(_, flat)| place_on(solid, flat, p).is_some())
        .map(|(index, _)| index)
        .collect();
    let mut sides = Vec::new();
    for (part, shape) in solid.parts.iter().enumerate() {
        let Some(side) = shape.side else { continue };
        if p[1] < side.y0 - EPS || p[1] > side.y1 + EPS {
            continue;
        }
        let r = side.r0 + ((side.r1 - side.r0) * (p[1] - side.y0)) / (side.y1 - side.y0);
        if (js::hypot(p[0], p[2]) - r).abs() > EPS {
            continue;
        }
        sides.push(OnSide {
            angle: if r < EPS {
                None
            } else {
                Some(p[2].atan2(p[0]))
            },
            part,
        });
    }
    (flats, sides)
}

/// `sideNormal`: a round side's outward normal at an angle round it.
pub fn side_normal(side: Side, angle: f64) -> V3 {
    let h = side.y1 - side.y0;
    unit([h * angle.cos(), side.r0 - side.r1, h * angle.sin()])
}

/// `oneSurface`: the same face, or faces of two parts in one plane facing
/// one way.
fn one_surface(solid: &Solid, i: usize, j: usize) -> bool {
    if i == j {
        return true;
    }
    let (xn, xp) = plane_of(solid, &solid.flats[i]);
    let (yn, yp) = plane_of(solid, &solid.flats[j]);
    dot(xn, yn) > 1.0 - EPS && dot(sub(yp, xp), xn).abs() < EPS
}

/// What two points share on the surface (`sharedSurface`).
pub enum Shared {
    Flats(Vec<usize>),
    Side { angle: f64, part: usize },
}

/// `sharedSurface`: a flat face both lie on (`a`'s faces), or the line up a
/// round side both lie on; None for a line through the inside.
pub fn shared_surface(solid: &Solid, a: V3, b: V3) -> Option<Shared> {
    let (at_flats, at_sides) = surfaces_at(solid, a);
    let (to_flats, to_sides) = surfaces_at(solid, b);
    let flats: Vec<usize> = at_flats
        .into_iter()
        .filter(|&index| {
            to_flats
                .iter()
                .any(|&other| one_surface(solid, index, other))
        })
        .collect();
    if !flats.is_empty() {
        return Some(Shared::Flats(flats));
    }
    for one in &at_sides {
        for other in &to_sides {
            if one.part != other.part {
                continue;
            }
            let Some(angle) = one.angle.or(other.angle) else {
                continue;
            };
            let same = match (one.angle, other.angle) {
                (Some(x), Some(y)) => ((x - y) / 2.0).sin().abs() < EPS,
                _ => true,
            };
            if same {
                return Some(Shared::Side {
                    angle,
                    part: one.part,
                });
            }
        }
    }
    None
}

/// The places along a line `runsInside` looks at, its ends left out.
const INSIDE_STEPS: usize = 8;

/// `insideWhole`: on a face two stacked parts share, or strictly inside a
/// part.
fn inside_whole(solid: &Solid, p: V3) -> bool {
    if solid
        .flats
        .iter()
        .any(|flat| solid.faces[flat.face].internal && place_on(solid, flat, p).is_some())
    {
        return true;
    }
    solid.parts.iter().enumerate().any(|(index, part)| {
        if let Some(round) = part.ball.or(part.dome) {
            let c = solid.vertices[round.centre];
            return length3(sub(p, c)) < round.r - EPS
                && (part.dome.is_none() || p[1] > c[1] + EPS);
        }
        if let Some(side) = part.side {
            if p[1] <= side.y0 + EPS || p[1] >= side.y1 - EPS {
                return false;
            }
            let r = side.r0 + ((side.r1 - side.r0) * (p[1] - side.y0)) / (side.y1 - side.y0);
            return js::hypot(p[0], p[2]) < r - EPS;
        }
        solid.faces.iter().all(|face| {
            face.part != index
                || face.corners.len() < 3
                || dot(sub(p, solid.vertices[face.corners[0]]), face.normal) < -EPS
        })
    })
}

/// `runsInside`: whether a line between two places on the solid runs
/// through its inside, every place along it inside the whole.
pub fn runs_inside(solid: &Solid, a: V3, b: V3) -> bool {
    (1..INSIDE_STEPS).all(|i| inside_whole(solid, lerp(a, b, i as f64 / INSIDE_STEPS as f64)))
}
