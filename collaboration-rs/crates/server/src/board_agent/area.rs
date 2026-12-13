//! A question canvas's answer area (`boardGeometry.ts`, Canvas parts, Epo
//! 2026-11-23): 1,920 × 1,200 board units from the top left the page block
//! keeps as `prop:area` (`[x, y]`), at (0, 0) when it keeps none. What lies
//! inside is what a student answers in and what the question's picture and
//! the grader show, so every record an agent writes on a question's canvas
//! reaches no further (Epo 2026-12-08, Q2 A): its box as turned, its shape
//! marks' points and labels, and a connector's ends.

use std::collections::{BTreeMap, HashMap};

use serde_json::{Value, json};
use yrs::{Any, Map, Out, ReadTxn};

use super::records::{self, Held, Layout, number_json};
use super::{settle, shape_marks};

pub const AREA_W: f64 = board_catalog::limits::ANSWER_AREA_WIDTH as f64;
pub const AREA_H: f64 = board_catalog::limits::ANSWER_AREA_HEIGHT as f64;
/// How far past the edge a point may sit and count as inside: a turned
/// box's corners carry float error.
const SLACK: f64 = 0.01;

/// The area's top left, in board units.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Area {
    pub x: f64,
    pub y: f64,
}

impl Area {
    /// The area the board's page block keeps, or (0, 0) without one.
    pub fn of<T: ReadTxn>(txn: &T, layout: &Layout) -> Area {
        let stored = match layout.blocks.get(txn, &layout.page) {
            Some(Out::YMap(page)) => page.get(txn, "prop:area"),
            _ => None,
        };
        match stored {
            Some(Out::Any(Any::Array(at))) => match at.as_ref() {
                [Any::Number(x), Any::Number(y)] if x.is_finite() && y.is_finite() => {
                    Area { x: *x, y: *y }
                }
                _ => Area { x: 0.0, y: 0.0 },
            },
            _ => Area { x: 0.0, y: 0.0 },
        }
    }

    pub fn json(self) -> Value {
        json!({ "x": number_json(self.x), "y": number_json(self.y), "w": AREA_W, "h": AREA_H })
    }

    fn holds(self, [x, y]: [f64; 2]) -> bool {
        x >= self.x - SLACK
            && y >= self.y - SLACK
            && x <= self.x + AREA_W + SLACK
            && y <= self.y + AREA_H + SLACK
    }

    fn said(self) -> String {
        format!(
            "the answer area runs from ({}, {}) to ({}, {})",
            number_json(self.x),
            number_json(self.y),
            number_json(self.x + AREA_W),
            number_json(self.y + AREA_H)
        )
    }
}

/// A record's box, `[x, y, w, h]`, when it has one.
fn record_box(record: &Value) -> Option<[f64; 4]> {
    Some([
        record.get("x")?.as_f64()?,
        record.get("y")?.as_f64()?,
        record.get("w")?.as_f64()?,
        record.get("h")?.as_f64()?,
    ])
}

/// Its turn, clockwise in degrees about the box's middle.
fn rotate(record: &Value) -> f64 {
    record.get("rotate").and_then(Value::as_f64).unwrap_or(0.0)
}

/// `[dx, dy]` from the box's middle (y down), turned and placed on the board.
fn turned([x, y, w, h]: [f64; 4], degrees: f64, [dx, dy]: [f64; 2]) -> [f64; 2] {
    let (sin, cos) = degrees.to_radians().sin_cos();
    [
        x + w / 2.0 + dx * cos - dy * sin,
        y + h / 2.0 + dx * sin + dy * cos,
    ]
}

/// A box's corners as turned.
pub(super) fn corners(record: &Value) -> Vec<[f64; 2]> {
    let Some(place @ [_, _, w, h]) = record_box(record) else {
        return Vec::new();
    };
    let degrees = rotate(record);
    [[-1.0, -1.0], [1.0, -1.0], [1.0, 1.0], [-1.0, 1.0]]
        .into_iter()
        .map(|[sx, sy]| turned(place, degrees, [sx * w / 2.0, sy * h / 2.0]))
        .collect()
}

/// A marked shape's points and labels on the board: its figure as the
/// editor draws it, in its frame (from the box's middle, y up).
fn mark_points(record: &Value, stored: &BTreeMap<String, Held>) -> Vec<[f64; 2]> {
    let (Some(place), Some(marks)) = (
        record_box(record),
        record.get("marks").and_then(Value::as_array),
    ) else {
        return Vec::new();
    };
    let Some((shape, outline)) = settle::figure_of(stored) else {
        return Vec::new();
    };
    let degrees = rotate(record);
    shape_marks::marks_to_graph(marks, &shape, &outline)
        .iter()
        .filter(|mark| mark.get("hidden") != Some(&Value::Bool(true)))
        .filter_map(|mark| shape_marks::vec2(mark.get("coords")?))
        .map(|[gx, gy]| turned(place, degrees, [gx, -gy]))
        .collect()
}

/// A connector's ends: a free end's point, a joined end's record's corners.
fn end_points(record: &Value, read: &records::Read) -> Vec<[f64; 2]> {
    ["source", "target"]
        .into_iter()
        .filter_map(|end| record.get(end))
        .flat_map(|end| match end.get("id").and_then(Value::as_str) {
            Some(id) => read
                .get(id)
                .map(|joined| corners(&joined.record))
                .unwrap_or_default(),
            None => end
                .get("position")
                .and_then(shape_marks::vec2)
                .into_iter()
                .collect(),
        })
        .collect()
}

/// The first of `ids` (the records a call wrote) that reaches outside the
/// area, with why.
pub fn outside(
    area: Area,
    ids: &[String],
    read: &records::Read,
    elements: &HashMap<String, BTreeMap<String, Held>>,
) -> Option<(String, String)> {
    for id in ids {
        let Some(found) = read.get(id) else {
            continue;
        };
        let record = &found.record;
        let box_out = corners(record).into_iter().find(|&at| !area.holds(at));
        let why = if let Some(at) = box_out {
            let [x, y, w, h] = record_box(record).unwrap_or_default();
            Some(format!(
                "its box ({}, {}, {} × {}{}) reaches ({}, {})",
                number_json(x),
                number_json(y),
                number_json(w),
                number_json(h),
                match rotate(record) {
                    0.0 => String::new(),
                    degrees => format!(", turned {}°", number_json(degrees)),
                },
                number_json(at[0].round()),
                number_json(at[1].round())
            ))
        } else if let Some(at) = elements
            .get(id)
            .map(|stored| mark_points(record, stored))
            .unwrap_or_default()
            .into_iter()
            .find(|&at| !area.holds(at))
        {
            Some(format!(
                "a mark of its figure sits at ({}, {})",
                number_json(at[0].round()),
                number_json(at[1].round())
            ))
        } else if found.kind == "connector" {
            end_points(record, read)
                .into_iter()
                .find(|&at| !area.holds(at))
                .map(|at| {
                    format!(
                        "an end reaches ({}, {})",
                        number_json(at[0].round()),
                        number_json(at[1].round())
                    )
                })
        } else {
            None
        };
        if let Some(why) = why {
            return Some((
                id.clone(),
                format!(
                    "{id} lies outside the answer area: {why}, and {}; draw inside it, as students answer and the picture shows only what lies there",
                    area.said()
                ),
            ));
        }
    }
    None
}
