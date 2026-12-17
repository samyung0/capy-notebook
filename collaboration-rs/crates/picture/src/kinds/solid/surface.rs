//! Custom polyhedra and two-sided sheets. Mirrors solid/surface.ts.
use super::super::plane::graph::number;
use super::mesh::{
    EPS, Solid, V3, cross, dot, edge_key, length3, mean, mul, same_place, sub, unit,
};
use board_catalog::limits::{
    SOLID_EDGES_MAX, SOLID_FACE_CORNERS_MAX, SOLID_FACES_MAX, SOLID_NET_OPEN_MAX, SOLID_SIZE_MAX,
    SOLID_VERTICES_MAX,
};
use std::collections::{HashMap, HashSet};
use yrs::Any;

#[derive(Clone, Debug, PartialEq)]
pub struct Net {
    pub flat: bool,
    pub labels: Option<Vec<char>>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Surface {
    pub discarded: Vec<[V3; 2]>,
    pub net: Option<Net>,
    pub vertices: Vec<V3>,
    pub faces: Vec<Vec<usize>>,
}

fn array(value: &Any) -> Option<&[Any]> {
    if let Any::Array(a) = value {
        Some(a)
    } else {
        None
    }
}
pub(super) fn convex(ps: &[V3]) -> bool {
    if ps.len() < 3 {
        return false;
    }
    let n = cross(sub(ps[1], ps[0]), sub(ps[2], ps[0]));
    if length3(n) < EPS {
        return false;
    }
    let normal = unit(n);
    ps.iter().enumerate().all(|(i, &a)| {
        let j = (i + 1) % ps.len();
        let side = cross(normal, sub(ps[j], a));
        dot(normal, sub(a, ps[0])).abs() <= EPS
            && ps
                .iter()
                .enumerate()
                .all(|(k, &b)| k == i || k == j || dot(side, sub(b, a)) > EPS)
    })
}
pub fn read(fields: &HashMap<String, Any>) -> Option<Surface> {
    let mut shape = geometry(fields)?;
    // A net stores one bounded, non-recursive source for the editor. Paint
    // the current pose, without a layout search in the drawing worker.
    if let Some(net) = fields.get("net") {
        let Any::Map(source) = net else {
            return None;
        };
        let expected = 4
            + usize::from(source.contains_key("labels"))
            + usize::from(source.contains_key("showLabels"));
        if fields.len() != 5 || source.len() != expected {
            return None;
        }
        let closed = geometry(source)?;
        let n = shape.faces.len();
        let parents = array(source.get("parents")?)?;
        let open = number(source.get("open")?)?;
        if open.fract() != 0.0
            || !(1.0..=SOLID_NET_OPEN_MAX as f64).contains(&open)
            || parents.len() != n
            || closed.faces.len() != n
        {
            return None;
        }
        let mut roots = 0;
        for (i, parent) in parents.iter().enumerate() {
            let p = number(parent)?;
            if p.fract() != 0.0 || p < 0.0 || p >= n as f64 {
                return None;
            }
            if p == i as f64 {
                roots += 1;
            }
        }
        if roots != 1 {
            return None;
        }
        // Each opened vertex maps to the same closed corner on every
        // incident face. Separate copies at a cut may share that corner.
        let mut origins = vec![None; shape.vertices.len()];
        for (face, original) in shape.faces.iter().zip(&closed.faces) {
            if face.len() != original.len() {
                return None;
            }
            for (&i, &vertex) in face.iter().zip(original) {
                if origins[i].replace(vertex).is_some_and(|v| v != vertex) {
                    return None;
                }
            }
        }
        let show = match source.get("showLabels") {
            None => false,
            Some(Any::Bool(v)) => *v,
            _ => return None,
        };
        let mut labels = None;
        if let Some(raw) = source.get("labels") {
            let letters = array(raw)?;
            if letters.len() != closed.vertices.len() {
                return None;
            }
            let mut names = Vec::with_capacity(letters.len());
            for letter in letters {
                let Any::String(text) = letter else {
                    return None;
                };
                if text.len() != 1 || !text.as_bytes()[0].is_ascii_uppercase() {
                    return None;
                }
                names.push(char::from(text.as_bytes()[0]));
            }
            if show {
                labels = Some(origins.into_iter().flatten().map(|i| names[i]).collect());
            }
        }
        shape.net = Some(Net {
            flat: open == 100.0,
            labels,
        });
    } else if let Some(lines) = fields.get("discarded") {
        let lines = array(lines)?;
        if fields.len() != 5 || !(1..=SOLID_EDGES_MAX as usize).contains(&lines.len()) {
            return None;
        }
        for line in lines {
            let [a, b] = array(line)? else {
                return None;
            };
            let pair = [vertex(a)?, vertex(b)?];
            if same_place(pair[0], pair[1]) {
                return None;
            }
            shape.discarded.push(pair);
        }
    } else if fields.len() != 4 {
        return None;
    }
    Some(shape)
}
fn vertex(point: &Any) -> Option<V3> {
    let [x, y, z] = array(point)? else {
        return None;
    };
    let p = [number(x)?, number(y)?, number(z)?];
    p.iter()
        .all(|n| n.abs() <= SOLID_SIZE_MAX as f64)
        .then_some(p)
}
fn geometry(fields: &HashMap<String, Any>) -> Option<Surface> {
    let points = array(fields.get("vertices")?)?;
    let loops = array(fields.get("faces")?)?;
    if !(3..=SOLID_VERTICES_MAX as usize).contains(&points.len())
        || !(1..=SOLID_FACES_MAX as usize).contains(&loops.len())
    {
        return None;
    }
    let mut vertices = Vec::new();
    for point in points {
        let p = vertex(point)?;
        if vertices.iter().any(|&q| same_place(p, q)) {
            return None;
        }
        vertices.push(p);
    }
    let mut used = HashSet::new();
    let mut seen = HashSet::new();
    let mut edges = HashMap::new();
    let mut faces = Vec::new();
    for raw in loops {
        let corners = array(raw)?;
        if !(3..=SOLID_FACE_CORNERS_MAX as usize).contains(&corners.len()) {
            return None;
        }
        let mut face = Vec::new();
        for item in corners {
            let i = number(item)?;
            if i.fract() != 0.0 || i < 0.0 || i >= vertices.len() as f64 {
                return None;
            }
            face.push(i as usize);
        }
        let mut key = face.clone();
        key.sort_unstable();
        if !seen.insert(key) || !convex(&face.iter().map(|&i| vertices[i]).collect::<Vec<_>>()) {
            return None;
        }
        for (i, &a) in face.iter().enumerate() {
            used.insert(a);
            let count = edges
                .entry(edge_key(a, face[(i + 1) % face.len()]))
                .or_insert(0);
            *count += 1;
            if *count > 2 {
                return None;
            }
        }
        faces.push(face);
    }
    (used.len() == vertices.len() && edges.len() <= SOLID_EDGES_MAX as usize).then_some(Surface {
        vertices,
        faces,
        discarded: Vec::new(),
        net: None,
    })
}

pub struct Plane {
    normal: V3,
    origin: V3,
}
pub fn occluders(solid: &Solid, eye: V3) -> Vec<Vec<Plane>> {
    solid
        .faces
        .iter()
        .filter_map(|face| {
            let view = dot(face.normal, eye);
            if view.abs() < EPS {
                return None;
            }
            let ps: Vec<_> = face.corners.iter().map(|&i| solid.vertices[i]).collect();
            let mid = mean(ps.iter().copied());
            let inward = |n, positive| if positive { n } else { mul(n, -1.0) };
            let mut planes = vec![Plane {
                normal: inward(face.normal, view < 0.0),
                origin: ps[0],
            }];
            for (i, &origin) in ps.iter().enumerate() {
                let n = unit(cross(eye, sub(ps[(i + 1) % ps.len()], origin)));
                planes.push(Plane {
                    normal: inward(n, dot(n, sub(mid, origin)) > 0.0),
                    origin,
                });
            }
            Some(planes)
        })
        .collect()
}
// Intersect the segment with each shadow prism, then merge their intervals.
fn covered(planes: &[Plane], a: V3, b: V3) -> Option<(f64, f64)> {
    let (mut lo, mut hi) = (0.0_f64, 1.0_f64);
    for (i, plane) in planes.iter().enumerate() {
        let margin = if i == 0 { EPS } else { -EPS };
        let start = dot(plane.normal, sub(a, plane.origin)) - margin;
        let end = dot(plane.normal, sub(b, plane.origin)) - margin;
        if start < 0.0 && end < 0.0 {
            return None;
        }
        if start < 0.0 {
            lo = lo.max(start / (start - end))
        }
        if end < 0.0 {
            hi = hi.min(start / (start - end))
        }
        if hi - lo <= EPS {
            return None;
        }
    }
    Some((lo, hi))
}
pub fn spans(faces: &[Vec<Plane>], a: V3, b: V3) -> Vec<(f64, f64, bool)> {
    let mut ranges: Vec<_> = faces.iter().filter_map(|f| covered(f, a, b)).collect();
    ranges.sort_by(|a, b| a.0.total_cmp(&b.0));
    let mut result = Vec::new();
    let mut end = 0.0;
    for (lo, hi) in ranges {
        if hi <= end {
            continue;
        }
        if lo > end + EPS {
            result.push((end, lo, false))
        }
        if let Some((_, last, true)) = result.last_mut() {
            *last = hi
        } else {
            result.push((lo, hi, true))
        }
        end = hi;
    }
    if end < 1.0 - EPS {
        result.push((end, 1.0, false))
    }
    result
}
