//! A solid's stored form and marks as the board's rules check them
//! (`solid/form.ts` `isSolidForm`, `isSolidMark`): parts stacked face to
//! face, each with its id and exactly its sizes, and marks naming the parts
//! they stand on by id with the kind each was made on. Which corners and
//! faces a part has is the drawing's to read.

use std::collections::{HashMap, HashSet};

use yrs::Any;

use super::records::Held;
use super::rules::{finite, is_id, js_length};
use board_catalog::limits::{SOLID_PARTS_MAX, SOLID_SIZE_MAX, SOLID_SIZE_MIN, SOLID_TEXT_MAX};

/// Each kind's sizes on its own (`SIZE_KEYS`); none for a kind no solid is.
fn size_keys(kind: &str) -> Option<&'static [&'static str]> {
    Some(match kind {
        "cone" | "cylinder" => &["r", "h"],
        "cube" => &["a"],
        "cuboid" | "triangularPyramid" | "rectangularPyramid" => &["w", "d", "h"],
        "frustum" => &["r", "t", "h"],
        "hemisphere" | "sphere" => &["r"],
        "prism" => &["w", "h", "l"],
        "pyramid" => &["w", "h"],
        _ => return None,
    })
}

/// A stacked part's own sizes (`TOP_SIZE_KEYS`).
fn top_size_keys(kind: &str) -> &'static [&'static str] {
    match kind {
        "hemisphere" => &[],
        _ => &["h"],
    }
}

/// What stacks on the one below (`fitsOn`): on a square top a pyramid or
/// cuboid, on a round one a cone or hemisphere.
fn fits_on(below: &str, kind: &str) -> bool {
    match below {
        "cube" | "cuboid" => matches!(kind, "pyramid" | "cuboid"),
        "cylinder" | "frustum" => matches!(kind, "cone" | "hemisphere"),
        _ => false,
    }
}

fn is_solid_kind(kind: &str) -> bool {
    kind == "surface" || size_keys(kind).is_some()
}

type Fields = HashMap<String, Any>;

fn object(value: &Any) -> Option<&Fields> {
    match value {
        Any::Map(map) => Some(map),
        _ => None,
    }
}

fn text(value: Option<&Any>) -> Option<&str> {
    match value {
        Some(Any::String(text)) => Some(text),
        _ => None,
    }
}

/// Exactly these keys (`keysAre`).
fn keys_are(value: &Fields, keys: &[&str]) -> bool {
    value.len() == keys.len() && keys.iter().all(|key| value.contains_key(*key))
}

fn is_size(value: Option<&Any>) -> bool {
    value
        .and_then(finite)
        .is_some_and(|size| (SOLID_SIZE_MIN as f64..=SOLID_SIZE_MAX as f64).contains(&size))
}

fn holds(part: &Fields, sizes: &[&str]) -> bool {
    let keys: Vec<&str> = ["id", "kind"]
        .into_iter()
        .chain(sizes.iter().copied())
        .collect();
    keys_are(part, &keys) && sizes.iter().all(|key| is_size(part.get(*key)))
}

/// Ids in the board's format, none twice (`areIds`).
fn are_ids<'a>(ids: impl IntoIterator<Item = Option<&'a str>>) -> bool {
    let mut seen = HashSet::new();
    ids.into_iter()
        .all(|id| id.is_some_and(|id| is_id(id) && seen.insert(id)))
}

/// A stored form (`isSolidForm`): a stack of parts, each with its own id,
/// the bottom one with exactly its sizes, each above it with exactly its
/// own height, each one a top below it takes.
pub fn is_solid_form(value: &Any) -> bool {
    let Any::Array(parts) = value else {
        return false;
    };
    let Some(parts) = parts.iter().map(object).collect::<Option<Vec<_>>>() else {
        return false;
    };
    let kinds: Vec<Option<&str>> = parts.iter().map(|part| text(part.get("kind"))).collect();
    let stack = (1..=SOLID_PARTS_MAX as usize).contains(&kinds.len())
        && kinds[0].is_some_and(is_solid_kind)
        && kinds.windows(2).all(|pair| match pair {
            [Some(below), Some(kind)] => fits_on(below, kind),
            _ => false,
        });
    if !(stack && are_ids(parts.iter().map(|part| text(part.get("id"))))) {
        return false;
    }
    if kinds[0] == Some("surface") {
        return picture::valid_surface(parts[0]);
    }
    let base = kinds[0].and_then(size_keys).unwrap_or_default();
    holds(parts[0], base)
        && parts[1..]
            .iter()
            .zip(&kinds[1..])
            .all(|(part, kind)| holds(part, top_size_keys(kind.unwrap_or_default())))
}

/// The most parts a mark stands on: an angle's three points.
const MARK_PARTS_MAX: usize = board_catalog::limits::SOLID_MARK_PARTS_MAX as usize;
const LABEL_OFFSET_MAX: f64 = board_catalog::limits::LABEL_OFFSET_MAX as f64;
const CORNERS_MAX: f64 = board_catalog::limits::SOLID_VERTICES_MAX as f64;
const FACES_MAX: f64 = board_catalog::limits::SOLID_FACES_MAX as f64;

/// A whole number from 0 up to `below` (`isIndex`).
fn index(value: Option<&Any>, below: f64) -> Option<f64> {
    value
        .and_then(finite)
        .filter(|n| n.fract() == 0.0 && *n >= 0.0 && *n < below)
}

fn is_index(value: Option<&Any>, below: f64) -> bool {
    index(value, below).is_some()
}

fn is_share(value: Option<&Any>, least: f64) -> bool {
    value
        .and_then(finite)
        .is_some_and(|n| (least..=1.0).contains(&n))
}

fn is_corner_pair(value: Option<&Any>, max: f64) -> bool {
    match value {
        Some(Any::Array(pair)) => {
            let corners: Vec<Option<f64>> =
                pair.iter().map(|corner| index(Some(corner), max)).collect();
            matches!(corners.as_slice(), [Some(a), Some(b)] if a != b)
        }
        _ => false,
    }
}

fn is_text(value: Option<&Any>) -> bool {
    text(value).is_some_and(|text| js_length(text) as i64 <= SOLID_TEXT_MAX)
}

/// The ref checks of a mark whose `on` holds `parts` parts (`refChecks`).
struct Refs {
    corners: f64,
    faces: f64,
    parts: f64,
}

impl Refs {
    fn part(&self, value: &Fields) -> bool {
        is_index(value.get("part"), self.parts)
    }

    fn corner_at(&self, value: &Fields) -> bool {
        keys_are(value, &["corner", "part"])
            && self.part(value)
            && is_index(value.get("corner"), self.corners)
    }

    fn face(&self, value: Option<&Any>) -> bool {
        value.and_then(object).is_some_and(|value| {
            keys_are(value, &["face", "part"])
                && self.part(value)
                && is_index(value.get("face"), self.faces)
        })
    }

    fn point(&self, value: Option<&Any>) -> bool {
        let Some(value) = value.and_then(object) else {
            return false;
        };
        if value.contains_key("segment") {
            let Some(id) = text(value.get("segment")).filter(|id| is_id(id)) else {
                return false;
            };
            return self.part(value)
                && ((keys_are(value, &["part", "segment", "other"])
                    && text(value.get("other")).is_some_and(|other| other != id && is_id(other)))
                    || (keys_are(value, &["part", "segment", "plane"])
                        && is_index(value.get("plane"), self.faces))
                    || (keys_are(value, &["part", "segment", "t"])
                        && is_share(value.get("t"), 0.0)));
        }
        if value.contains_key("corner") {
            return self.corner_at(value);
        }
        if value.contains_key("edge") {
            return keys_are(value, &["edge", "part", "t"])
                && self.part(value)
                && is_corner_pair(value.get("edge"), self.corners)
                && is_share(value.get("t"), 0.0);
        }
        keys_are(value, &["face", "part", "u", "v"])
            && self.part(value)
            && is_index(value.get("face"), self.faces)
            && is_share(value.get("u"), -1.0)
            && is_share(value.get("v"), -1.0)
    }

    fn length_at(&self, value: Option<&Any>) -> bool {
        let Some(value) = value.and_then(object) else {
            return false;
        };
        if value.contains_key("segment") {
            return keys_are(value, &["segment"]) && text(value.get("segment")).is_some_and(is_id);
        }
        if value.contains_key("side") {
            return keys_are(value, &["part", "side"])
                && self.part(value)
                && matches!(text(value.get("side")), Some("left" | "right"));
        }
        keys_are(value, &["edge", "part"])
            && self.part(value)
            && is_corner_pair(value.get("edge"), self.corners)
    }

    fn list(value: Option<&Any>, n: usize, fits: impl Fn(Option<&Any>) -> bool) -> bool {
        matches!(value, Some(Any::Array(items)) if items.len() == n && items.iter().all(|item| fits(Some(item))))
    }
}

/// A part a mark stands on, by id with a kind (`isMarkPart`).
fn mark_part(value: &Any) -> Option<(&str, &str)> {
    let part = object(value)?;
    let (id, kind) = (text(part.get("id"))?, text(part.get("kind"))?);
    (keys_are(part, &["id", "kind"]) && is_id(id) && is_solid_kind(kind)).then_some((id, kind))
}

/// A stored mark (`isSolidMark`), by its type's keys and its refs' ranges:
/// `on` up to three parts, each named once.
pub fn check_solid_mark(mark: &Any) -> Result<(), String> {
    let mark = object(mark).ok_or("expected a solid mark")?;
    let Some(Any::Array(on)) = mark.get("on") else {
        return Err("on must list the parts the mark uses".into());
    };
    let parts = on
        .iter()
        .map(mark_part)
        .collect::<Option<Vec<_>>>()
        .ok_or("each part in on needs its id and kind")?;
    if !((1..=MARK_PARTS_MAX).contains(&parts.len())
        && are_ids(parts.iter().map(|(id, _)| Some(*id))))
    {
        return Err(format!("on must list 1 to {MARK_PARTS_MAX} distinct parts"));
    }
    let custom = matches!(parts.as_slice(), [(_, "surface")]);
    let refs = Refs {
        corners: if custom { CORNERS_MAX } else { 8.0 },
        faces: if custom { FACES_MAX } else { 6.0 },
        parts: parts.len() as f64,
    };
    let kind = text(mark.get("type")).ok_or("missing solid mark type")?;
    let offset = mark.get("labelOffset");
    if let Some(value) = offset
        && (matches!(kind, "segment" | "shade")
            || (kind == "section" && !mark.contains_key("measure"))
            || !matches!(value, Any::Array(v) if v.len()==2 && v.iter().all(|d|finite(d).is_some_and(|n|n.abs()<=LABEL_OFFSET_MAX))))
    {
        return Err(format!(
            "labelOffset needs two drawing pixel offsets from -{LABEL_OFFSET_MAX} to {LABEL_OFFSET_MAX} on a labelled mark"
        ));
    }
    let leader = mark.get("leader");
    if let Some(value) = leader
        && (!matches!(kind, "name" | "point") || !matches!(value, Any::Bool(_)))
    {
        return Err("leader must be a boolean on a name or point".into());
    }
    for key in ["arcScale", "labelDistance"] {
        if let Some(value) = mark.get(key)
            && (!matches!(kind, "angle" | "planeAngle" | "faceAngle" | "lineFace")
                || !finite(value).is_some_and(|n| board_catalog::ANGLE_SCALES.contains(&n)))
        {
            return Err(format!(
                "{key} must be {} on an angle",
                board_catalog::ANGLE_SCALES_TEXT
            ));
        }
    }
    let size = mark.get("size");
    if let Some(value) = size {
        use board_catalog::limits::{TEXT_SIZE_MAX, TEXT_SIZE_MIN};
        if matches!(kind, "segment" | "shade")
            || (kind == "section" && !mark.contains_key("measure"))
            || finite(value).is_none_or(|n| {
                n.fract() != 0.0 || !(TEXT_SIZE_MIN as f64..=TEXT_SIZE_MAX as f64).contains(&n)
            })
        {
            return Err(format!(
                "label size must be {TEXT_SIZE_MIN} to {TEXT_SIZE_MAX} px on a labelled mark"
            ));
        }
    }
    let keys = |rest: &[&str]| {
        let all: Vec<&str> = ["id", "on"]
            .into_iter()
            .chain(leader.map(|_| "leader"))
            .chain(mark.get("arcScale").map(|_| "arcScale"))
            .chain(mark.get("labelDistance").map(|_| "labelDistance"))
            .chain(size.map(|_| "size"))
            .chain(offset.map(|_| "labelOffset"))
            .chain(rest.iter().copied())
            .collect();
        keys_are(mark, &all)
    };
    let at = mark.get("at");
    let fits = match kind {
        "name" => {
            let [(id, kind)] = parts.as_slice() else {
                return Err("a name is on exactly one part".into());
            };
            let corner = at
                .and_then(object)
                .filter(|at| refs.corner_at(at))
                .and_then(|at| index(at.get("corner"), CORNERS_MAX))
                .ok_or(r#"a name needs an at object like {"part": 0, "corner": 3}"#)?;
            let expected = format!("name-{id}-{kind}-{}", corner as i64);
            if text(mark.get("id")) != Some(&expected) {
                return Err(format!("this name's id must be {expected}"));
            }
            keys(&["at", "text", "type"])
        }
        "point" => keys(&["at", "text", "type"]) && refs.point(at),
        "shade" => {
            keys(&["at", "type"])
                && matches!(at,Some(Any::Array(points))
           if (3..=board_catalog::limits::SOLID_FACE_CORNERS_MAX as usize).contains(&points.len())
             && points.iter().all(|p| refs.point(Some(p))))
        }
        "text" => picture::valid_solid_text(mark),
        "section" => picture::valid_section(mark),
        "sectionLabel" => {
            picture::valid_section(mark)
                && matches!(at,Some(Any::Array(points)) if points.iter().all(|p| refs.point(Some(p))))
        }
        "segment" => {
            let mut required = vec!["from", "to", "type"];
            if mark.contains_key("style") {
                if !matches!(
                    text(mark.get("style")),
                    Some("auto" | "solid" | "dashed" | "dotted")
                ) {
                    return Err("segment style must be auto, solid, dashed or dotted".into());
                }
                required.push("style");
            }
            for key in ["weight", "parallel", "ticks"] {
                if mark.contains_key(key) {
                    if index(mark.get(key), 4.0).is_none_or(|n| n < 1.0) {
                        return Err(format!("segment {key} must be 1, 2 or 3"));
                    }
                    required.push(key);
                }
            }
            keys(&required) && refs.point(mark.get("from")) && refs.point(mark.get("to"))
        }
        "planeAngle" => keys(&["at", "text", "type"]) && Refs::list(at, 4, |p| refs.point(p)),
        "angle" => keys(&["at", "text", "type"]) && Refs::list(at, 3, |p| refs.point(p)),
        "lineFace" => {
            keys(&["face", "line", "text", "type"])
                && Refs::list(mark.get("line"), 2, |p| refs.point(p))
                && refs.face(mark.get("face"))
        }
        "faceAngle" => {
            keys(&["faces", "text", "type"]) && Refs::list(mark.get("faces"), 2, |f| refs.face(f))
        }
        "length" => {
            let valid = if let Some(value) = mark.get("dimension") {
                finite(value).is_some_and(|n| matches!(n.abs(), 1.0 | 2.0 | 3.0))
                    && keys(&["at", "text", "type", "dimension"])
            } else {
                keys(&["at", "text", "type"])
            };
            valid && refs.length_at(at)
        }
        _ => return Err("unknown solid mark type".into()),
    };
    if !matches!(kind, "segment" | "shade" | "section" | "sectionLabel")
        && !is_text(mark.get("text"))
    {
        return Err(format!(
            "this solid mark needs text of at most {SOLID_TEXT_MAX} UTF-16 units"
        ));
    }
    if fits {
        Ok(())
    } else {
        Err(format!(
            "check the {kind} mark's keys and references in canvas-geometry"
        ))
    }
}

/// How many of a solid's marks are drawn (`placedMarks`): those whose parts
/// all stand in its form with the kinds they were made on.
pub fn marks_in_view(form: Option<&Held>, marks: Option<&Held>) -> usize {
    let kinds: HashMap<&str, &str> = match form {
        Some(Held::Plain(Any::Array(parts))) => parts
            .iter()
            .filter_map(|part| {
                let part = object(part)?;
                Some((text(part.get("id"))?, text(part.get("kind"))?))
            })
            .collect(),
        _ => HashMap::new(),
    };
    super::records::keyed_items(marks.unwrap_or(&Held::Other))
        .iter()
        .filter(|(_, _, mark)| {
            matches!(object(mark).and_then(|mark| mark.get("on")), Some(Any::Array(on))
            if on.iter().all(|part| {
                let part = object(part);
                let (id, kind) = (
                    part.and_then(|part| text(part.get("id"))),
                    part.and_then(|part| text(part.get("kind"))),
                );
                id.and_then(|id| kinds.get(id)).is_some_and(|held| Some(*held) == kind)
            }))
        })
        .count()
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use super::*;

    fn any(value: Value) -> Any {
        notes::figure_map::json_any(&value)
    }

    #[test]
    fn section_uses_one_round_part_and_an_interior_plane() {
        let mut mark = json!({"id":"s","type":"section","on":[{"id":"c","kind":"cylinder"}],
            "at":{"part":0,"t":0.55,"tilt":90,"bearing":-180},"shaded":false});
        for kind in ["cylinder", "cone", "frustum", "sphere", "hemisphere"] {
            mark["on"][0]["kind"] = json!(kind);
            check_solid_mark(&any(mark.clone())).unwrap();
        }
        for (field, value) in [
            ("part", 1),
            ("t", 0),
            ("t", 1),
            ("tilt", 91),
            ("bearing", -181),
            ("extra", 0),
        ] {
            let mut bad = mark.clone();
            bad["at"][field] = json!(value);
            assert!(check_solid_mark(&any(bad)).is_err());
        }
        for (field, value) in [
            ("on", json!([{"id":"a","kind":"cube"}])),
            (
                "on",
                json!([{"id":"a","kind":"cylinder"},{"id":"b","kind":"cone"}]),
            ),
            ("shaded", json!(1)),
            ("text", json!("cut")),
        ] {
            let mut bad = mark.clone();
            bad[field] = value;
            assert!(check_solid_mark(&any(bad)).is_err());
        }
    }

    #[test]
    fn solid_text_uses_one_part_and_a_free_edge_or_face_anchor() {
        let accepts = |v: &Value| check_solid_mark(&any(v.clone())).is_ok();
        let mut mark =
            json!({"id":"t","type":"text","text":"Surface","on":[{"id":"b","kind":"cuboid"}]});
        for anchor in [
            json!({"part":0,"x":0.0,"y":1.0}),
            json!({"part":0,"edge":[0,7],"t":0.5}),
            json!({"part":0,"face":5,"u":-0.5,"v":1.0}),
        ] {
            let free = anchor.get("x").is_some();
            mark["at"] = anchor;
            mark["labelOffset"] = json!([-512, 12.5]);
            assert_eq!(accepts(&mark), !free);
            for bad in [json!([513, 0]), json!([1]), json!([0, "1"])] {
                mark["labelOffset"] = bad;
                assert!(!accepts(&mark));
            }
            mark.as_object_mut().unwrap().remove("labelOffset");
            assert!(accepts(&mark));
            for size in [json!(8), json!(96)] {
                mark["size"] = size;
                assert!(accepts(&mark));
            }
            for size in [json!(7), json!(18.5), json!(97), json!("20")] {
                mark["size"] = size;
                assert!(!accepts(&mark));
            }
            mark.as_object_mut().unwrap().remove("size");
        }
        for bad in [
            json!({"part":0,"x":1.01,"y":0.5}),
            json!({"part":1,"x":0.5,"y":0.5}),
            json!({"part":0,"x":0.5,"y":0.5,"face":1}),
            json!({"part":0,"corner":1}),
            json!({"part":0,"edge":[2,2],"t":0.5}),
            json!({"part":0,"edge":[0,8],"t":0.5}),
            json!({"part":0,"face":6,"u":0,"v":0}),
        ] {
            mark["at"] = bad;
            assert!(!accepts(&mark));
        }
        mark["on"][0]["kind"] = json!("surface");
        mark["text"] = json!("😀".repeat(8));
        assert!(accepts(&mark));
        mark["text"] = json!("😀".repeat(9));
        assert!(!accepts(&mark));
        mark["text"] = json!("");
        assert!(!accepts(&mark));
    }

    #[test]
    fn section_measurements_check_owner_reference_and_label_bounds() {
        let accepts = |v: &Value| check_solid_mark(&any(v.clone())).is_ok();
        let mut round = json!({"id":"s","type":"section","on":[{"id":"a","kind":"cone"}],"at":{"part":0,"t":0.5,"tilt":0,"bearing":0},"shaded":true,"measure":"slant","text":"x"});
        assert!(accepts(&round));
        round["at"]["tilt"] = json!(10);
        assert!(!accepts(&round));
        round["measure"] = json!("area");
        assert!(accepts(&round));
        round["text"] = json!("12345678901234567");
        assert!(!accepts(&round));

        let mut flat = json!({"id":"s","type":"sectionLabel","on":[{"id":"p","kind":"pyramid"}],"at":[{"part":0,"corner":0},{"part":0,"corner":1},{"part":0,"corner":2}],"measure":"distance","base":0});
        assert!(accepts(&flat));
        flat["base"] = json!(6);
        assert!(!accepts(&flat));
        flat["measure"] = json!("area");
        flat.as_object_mut().unwrap().remove("base");
        assert!(accepts(&flat));
        flat["at"][0]["corner"] = json!(9);
        assert!(!accepts(&flat));
    }

    #[test]
    fn standalone_pyramids_take_width_depth_height_and_marks() {
        for (kind, apex) in [("triangularPyramid", 3), ("rectangularPyramid", 4)] {
            let base = json!({"id":"p","kind":kind,"w":1,"d":20,"h":6.5});
            assert!(is_solid_form(&any(json!([base]))));
            assert!(!is_solid_form(&any(
                json!([{"id":"p","kind":kind,"w":5,"h":6}])
            )));
            assert!(!is_solid_form(&any(
                json!([{"id":"q","kind":"cube","a":4},{"id":"p","kind":kind,"h":6}])
            )));
            assert!(!is_solid_form(&any(
                json!([base,{"id":"q","kind":"pyramid","h":6}])
            )));
            check_solid_mark(&any(json!({
                "id":format!("name-p-{kind}-{apex}"),"on":[{"id":"p","kind":kind}],
                "type":"name","at":{"part":0,"corner":apex},"text":"P"
            })))
            .unwrap();
        }
    }

    #[test]
    fn a_form_is_a_stack_of_parts_with_exactly_their_sizes() {
        let form = |value: Value| is_solid_form(&any(value));
        assert!(form(
            json!([{ "id": "p1", "kind": "cuboid", "w": 6, "d": 4, "h": 3 }])
        ));
        assert!(form(json!([
            { "id": "p1", "kind": "cylinder", "r": 2.5, "h": 6 },
            { "id": "p2", "kind": "cone", "h": 4 },
        ])));
        assert!(form(json!([
            { "id": "p1", "kind": "cube", "a": 4 },
            { "id": "p2", "kind": "cuboid", "h": 3 },
            { "id": "p3", "kind": "pyramid", "h": 2 },
        ])));
        assert!(form(json!([
            { "id": "p1", "kind": "frustum", "r": 4, "t": 2.5, "h": 5 },
            { "id": "p2", "kind": "hemisphere" },
        ])));
        // A cone on a cube, a part on a cone, a size out of range, a size
        // too many, one id twice, no parts, five parts.
        assert!(!form(
            json!([{ "id": "p1", "kind": "cube", "a": 4 }, { "id": "p2", "kind": "cone", "h": 4 }])
        ));
        assert!(!form(
            json!([{ "id": "p1", "kind": "cone", "r": 3, "h": 6 }, { "id": "p2", "kind": "cone", "h": 4 }])
        ));
        assert!(!form(json!([{ "id": "p1", "kind": "cube", "a": 21 }])));
        assert!(!form(
            json!([{ "id": "p1", "kind": "cube", "a": 4, "h": 2 }])
        ));
        assert!(!form(
            json!([{ "id": "p1", "kind": "cube", "a": 4 }, { "id": "p1", "kind": "cuboid", "h": 3 }])
        ));
        assert!(!form(json!([])));
        let tall: Vec<Value> = std::iter::once(json!({ "id": "p0", "kind": "cube", "a": 4 }))
            .chain((1..5).map(|i| json!({ "id": format!("p{i}"), "kind": "cuboid", "h": 1 })))
            .collect();
        assert!(!form(json!(tall)));
    }

    #[test]
    fn shade_bounds() {
        for n in [2, 3, 8, 9] {
            let points = (0..n)
                .map(|i| json!({"part":0,"corner":i%8}))
                .collect::<Vec<_>>();
            let mark =
                any(json!({"id":"s","on":[{"id":"p","kind":"cube"}],"type":"shade","at":points}));
            assert_eq!(check_solid_mark(&mark).is_ok(), (3..=8).contains(&n));
        }
    }

    #[test]
    fn segment_styles_and_parallel_and_equal_length_marks() {
        let mut segment = json!({"id":"AB","on":[{"id":"p","kind":"cube"}],"type":"segment","from":{"part":0,"corner":0},"to":{"part":0,"corner":1},"parallel":3,"weight":1,"ticks":2});
        for style in ["auto", "solid", "dashed", "dotted"] {
            segment["style"] = json!(style);
            check_solid_mark(&any(segment.clone())).unwrap();
        }
        for (key, bad) in [
            ("style", json!("dash")),
            ("parallel", json!(0)),
            ("parallel", json!(4)),
            ("ticks", json!(4)),
            ("ticks", json!(1.5)),
            ("leader", json!(true)),
            ("weight", json!(1.5)),
            ("weight", json!("2")),
        ] {
            let mut invalid = segment.clone();
            invalid[key] = bad;
            assert!(check_solid_mark(&any(invalid)).is_err());
        }
    }

    #[test]
    fn a_mark_holds_its_types_keys_and_refs_in_range() {
        let mark = |value: Value| check_solid_mark(&any(value)).is_ok();
        let on = json!([{ "id": "p1", "kind": "cuboid" }]);
        assert!(mark(
            json!({ "id": "name-p1-cuboid-3", "on": on, "type": "name", "at": { "part": 0, "corner": 3 }, "text": "D", "leader":true })
        ));
        assert!(!mark(
            json!({ "id": "name-p1-cuboid-2", "on": on, "type": "name", "at": { "part": 0, "corner": 3 }, "text": "D" })
        ));
        assert!(mark(
            json!({ "id": "P", "on": on, "type": "point", "at": { "part": 0, "edge": [0, 6], "t": 0.5 }, "text": "M", "leader":false })
        ));
        assert!(!mark(
            json!({ "id": "P", "on": on, "type": "point", "at": { "part": 0, "edge": [6, 6], "t": 0.5 }, "text": "M" })
        ));
        assert!(mark(
            json!({ "id": "P", "on": on, "type": "point", "at": { "part": 0, "face": 1, "u": -1, "v": 0.5 }, "text": "" })
        ));
        assert!(!mark(
            json!({ "id": "P", "on": on, "type": "point", "at": { "part": 1, "corner": 0 }, "text": "" })
        ));
        assert!(mark(
            json!({ "id": "AG", "on": on, "type": "segment", "from": { "part": 0, "corner": 0 }, "to": { "part": 0, "corner": 6 } })
        ));
        assert!(mark(
            json!({ "id": "a", "on": on, "type": "angle", "at": [{ "part": 0, "corner": 6 }, { "part": 0, "corner": 0 }, { "part": 0, "corner": 2 }], "text": "θ" })
        ));
        let axis = json!({"id":"axis","on":on,"type":"planeAngle","at":[{"part":0,"corner":0},{"part":0,"corner":2},{"part":0,"corner":1},{"part":0,"corner":4}],"text":"α"});
        assert!(mark(axis.clone()));
        let mut short = axis;
        short["at"].as_array_mut().unwrap().pop();
        assert!(!mark(short));
        assert!(mark(
            json!({ "id": "lf", "on": on, "type": "lineFace", "line": [{ "part": 0, "corner": 0 }, { "part": 0, "corner": 6 }], "face": { "part": 0, "face": 0 }, "text": "θ" })
        ));
        assert!(mark(
            json!({ "id": "ff", "on": on, "type": "faceAngle", "faces": [{ "part": 0, "face": 0 }, { "part": 0, "face": 2 }], "text": "" })
        ));
        assert!(mark(
            json!({ "id": "l", "on": on, "type": "length", "at": { "segment": "AG" }, "text": "5 cm" })
        ));
        for level in [-3, -1, 0, 2, 3, 4] {
            assert_eq!(
                mark(
                    json!({ "id": "l", "on": on, "type": "length", "at": { "segment": "AG" }, "text": "5 cm", "dimension":level })
                ),
                !matches!(level, 0 | 4)
            );
        }
        assert!(mark(
            json!({ "id": "l", "on": on, "type": "length", "at": { "part": 0, "side": "left" }, "text": "5 cm" })
        ));
        assert!(!mark(
            json!({ "id": "l", "on": on, "type": "length", "at": { "part": 0, "edge": [0, 1] }, "text": "seventeen letters" })
        ));
        assert!(!mark(
            json!({ "id": "l", "on": on, "type": "length", "at": { "part": 0, "edge": [0, 1] }, "text": "x", "extra": 1 })
        ));
        assert!(!mark(
            json!({ "id": "P", "on": [], "type": "point", "at": { "part": 0, "corner": 0 }, "text": "" })
        ));
        assert!(!mark(
            json!({ "id": "P", "on": [{ "id": "p1", "kind": "cuboid" }, { "id": "p1", "kind": "cube" }], "type": "point", "at": { "part": 0, "corner": 0 }, "text": "" })
        ));
    }
}
