//! Solid cards (`boardSolid.ts` `solidRenderer`, `solid/paint.ts`
//! `paintFigure`): the solid's figure at the stored turn, filling the card,
//! in the card's box turned about its middle, painted in the light paper's
//! ink (`cardPaper`, `EXPORT_PAPER` as Done images it): edges 2, hidden
//! edges 1.4 dashed 6 5, added segments 1.6, angle arcs and right angles
//! 1.4, placed points' dots 3.5 and ready-made centres' 3. At unit scale,
//! names 14 px and lengths 13 px in Liberation Sans for Arial, angle labels 17 px in
//! Liberation Serif italic for Times New Roman (plan §4). Labels are plain
//! text: a solid holds no formulas.
//!
//! The submodules are `solid/form.ts` (`form`), `mesh.ts` (`mesh`) and
//! `figure.ts` (`figure`).

mod figure;
mod form;
mod measurement;
mod mesh;
mod round_section;
mod surface;

/// Use the same face validation at write time and when drawing a saved board.
pub fn valid_surface(fields: &std::collections::HashMap<String, yrs::Any>) -> bool {
    surface::read(fields).is_some()
}

/// Apply the renderer's label, coordinate and part bounds on agent writes.
pub fn valid_solid_text(fields: &std::collections::HashMap<String, yrs::Any>) -> bool {
    matches!(
        form::read_mark(fields, "text"),
        Ok(form::Mark {
            body: form::Body::Text { .. },
            ..
        })
    )
}

/// Check saved sections against the same plane and owner bounds used to draw them.
pub fn valid_section(fields: &std::collections::HashMap<String, yrs::Any>) -> bool {
    matches!(
        form::read_mark(fields, "section"),
        Ok(form::Mark {
            body: form::Body::Section { .. } | form::Body::SectionLabel { .. },
            ..
        })
    )
}

use std::f64::consts::PI;

use tiny_skia::{Color, LineCap, LineJoin};

use super::plane::canvas::{Baseline, Canvas};
use super::plane::graph::export_paper;
use super::plane::keyed;
use super::{Align, Ctx, Props};
use crate::board::{Item, Value};
use crate::geometry::Matrix;
use crate::text::Font;
use crate::{Refusal, display};
use figure::{Figure, Look, MarkKind, Turn, card_figure};
use form::Style;
use mesh::V2;

/// `DEFAULT_TURN`, which a new card writes.
const DEFAULT_TURN: Turn = Turn {
    depth: [0.0, 0.0],
    pitch: 24.0,
    yaw: -34.0,
};

const EDGE: f64 = 2.0;
const HIDDEN: f64 = 1.4;
const SEGMENT: f64 = 1.6;
const ARC: f64 = 1.4;
const DASH: [f64; 2] = [6.0, 5.0];
const DOT: [f64; 2] = [1.0, 5.0];
const POINT_DOT: f64 = 3.5;
const CENTRE_DOT: f64 = 3.0;

/// `solidRenderer`, with the card's stored props as the model reads them.
pub fn draw(item: &Item, ctx: &Ctx) -> Result<Vec<display::Item>, Refusal> {
    let p = Props(item);
    let [x, y, w, h] = p.xywh()?;
    let rotate = p.number("rotate", 0.0)?;
    let what = format!("solid {}", item.id);
    let form = match p.raw("form") {
        Some(Value::Plain(form)) => form::read_form(Some(form), &what)?,
        _ => return Err(Refusal::Board(format!("{what}: form"))),
    };
    let look = match p.string("hiddenEdges", "dashed")? {
        "dashed" => Look::Dashed,
        "hidden" => Look::Hidden,
        "shown" => Look::Shown,
        _ => return Err(Refusal::Board(format!("{what}: hiddenEdges"))),
    };
    let angle = p.number("depthAngle", 45.0)?;
    let scale = p.number("depthScale", 0.0)?;
    if !(0.0..=1.0).contains(&scale) || !(-180.0..=180.0).contains(&angle) {
        return Err(Refusal::Board(format!("{what}: oblique projection")));
    }
    let angle = angle.to_radians();
    let turn = Turn {
        depth: [scale * angle.cos(), scale * angle.sin()],
        pitch: p.number("pitch", DEFAULT_TURN.pitch)?,
        yaw: p.number("yaw", DEFAULT_TURN.yaw)?,
    };
    let marks = keyed(p.raw("marks"), &format!("{what} marks"), false)?
        .into_iter()
        .map(|mark| form::read_mark(mark, &format!("{what} mark")))
        .collect::<Result<Vec<_>, _>>()?;
    let solid = mesh::build(&form);
    // Lay out labels and their spacing in a smaller frame on large cards.
    // Inverse pen sizes keep line weights independent of the label scale.
    let scale = (w.min(h) / 360.0).clamp(1.0, 2.5);
    let figure = card_figure(solid, &form, turn, look, &marks, w / scale, h / scale);
    // Turned round its middle, as a plane card is.
    let matrix = ctx
        .frame
        .origin(x, y)
        .translate(w / 2.0, h / 2.0)
        .rotate(rotate)
        .translate(-w / 2.0, -h / 2.0)
        .multiply(Matrix::scale(scale));
    let mut canvas = Canvas::new(ctx.fonts, matrix);
    let paper = export_paper();
    paint(&mut canvas, &figure, paper.ink, paper.text, scale)?;
    Ok(canvas.items)
}

/// `stroke` in `paintFigure`: the lines as one path at `width`.
fn stroke(c: &mut Canvas, lines: &[Vec<V2>], width: f64, dash: &[f64]) {
    if lines.is_empty() {
        return;
    }
    c.set_line_width(width);
    c.set_line_dash(dash);
    c.begin_path();
    // `trace`.
    for line in lines {
        c.move_to(line[0][0], line[0][1]);
        for point in &line[1..] {
            c.line_to(point[0], point[1]);
        }
    }
    c.stroke();
}

/// `paintFigure`.
fn paint(
    c: &mut Canvas,
    figure: &Figure,
    ink: Option<Color>,
    quiet: Color,
    scale: f64,
) -> Result<(), Refusal> {
    let dash = DASH.map(|d| d / scale);
    let dotted = DOT.map(|d| d / scale);
    c.pen.stroke = ink;
    c.pen.cap = LineCap::Round;
    c.pen.join = LineJoin::Round;
    // Translucent washes sit under all linework and names.
    for mark in &figure.marks {
        if let Some((first, rest)) = mark.shade.split_first() {
            c.pen.fill = ink;
            c.pen.alpha = 0.22;
            c.begin_path();
            c.move_to(first[0], first[1]);
            for q in rest {
                c.line_to(q[0], q[1]);
            }
            c.close_path();
            c.fill();
            c.pen.alpha = 1.0;
        }
    }
    // Batch equal strokes, as in markStrokes.
    let mark_strokes = |c: &mut Canvas, style: Style, base: f64, dash: &[f64]| {
        for weight in 1..=3 {
            let lines: Vec<_> = figure
                .marks
                .iter()
                .flat_map(|mark| &mark.lines)
                .filter(|line| line.style == style && line.weight == weight)
                .map(|line| line.line.to_vec())
                .collect();
            stroke(c, &lines, base * f64::from(weight) / (2.0 * scale), dash);
        }
    };
    stroke(c, &figure.discarded, SEGMENT / scale, &dotted);
    stroke(c, &figure.hidden, HIDDEN / scale, &dash);
    mark_strokes(c, Style::Dashed, HIDDEN, &dash);
    mark_strokes(c, Style::Dotted, SEGMENT, &dotted);
    stroke(c, &figure.edges, EDGE / scale, &[]);
    if let Some((at, r)) = figure.circle {
        c.set_line_width(EDGE / scale);
        c.set_line_dash(&[]);
        c.begin_path();
        c.arc(at[0], at[1], r, 0.0, PI * 2.0, false)?;
        c.stroke();
    }
    mark_strokes(c, Style::Solid, SEGMENT, &[]);
    let chevrons: Vec<_> = figure
        .marks
        .iter()
        .flat_map(|mark| mark.chevrons.iter().cloned())
        .collect();
    stroke(c, &chevrons, 1.5 / scale, &[]);
    // `markArcs`: the marks' arcs and right angles.
    let arcs: Vec<Vec<V2>> = figure
        .marks
        .iter()
        .flat_map(|mark| mark.arc.iter().chain(&mark.squares).cloned())
        .collect();
    stroke(c, &arcs, ARC / scale, &[]);
    c.pen.fill = ink;
    // `dotsOf`: every dot and its size.
    let dots = figure.dots.iter().map(|&at| (at, CENTRE_DOT)).chain(
        figure
            .marks
            .iter()
            .filter_map(|mark| mark.dot.map(|at| (at, POINT_DOT))),
    );
    for ([x, y], r) in dots {
        c.begin_path();
        c.arc(x, y, r / scale, 0.0, PI * 2.0, false)?;
        c.fill();
    }
    // Reuse the three standard fonts. Build a different one only for a resized label.
    let name = Font::new(c.fonts, "Arial", "400", false, 14.0)?;
    let length = Font::new(c.fonts, "Arial", "400", false, 13.0)?;
    let angle = Font::new(c.fonts, "Times New Roman", "400", true, 17.0)?;
    let names = figure.names.iter().map(|label| (label, &name, false, ink));
    let labels = figure.marks.iter().filter_map(|mark| {
        let label = mark.label.as_ref()?;
        let italic = matches!(
            mark.kind,
            MarkKind::Angle | MarkKind::LineFace | MarkKind::FaceAngle
        );
        Some((
            label,
            if italic { &angle } else { &length },
            italic,
            if italic { ink } else { Some(quiet) },
        ))
    });
    for (label, standard, italic, fill) in names.chain(labels) {
        let custom;
        let font = if let Some(size) = label.size {
            custom = Font::new(
                c.fonts,
                if italic { "Times New Roman" } else { "Arial" },
                "400",
                italic,
                size,
            )?;
            &custom
        } else {
            standard
        };
        c.pen.fill = fill;
        c.fill_text(
            font,
            &label.text,
            label.at[0],
            label.at[1],
            Align::Center,
            Baseline::Middle,
        )?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use tiny_skia::Point;

    use super::super::plane::tests::{drawn, item};
    use super::*;

    const CUBOID: &str = r#"[{"id":"b0","kind":"cuboid","w":6,"d":4,"h":3}]"#;

    fn card(form: &str, extra: &str) -> Item {
        item(
            "solid",
            &format!(r#"{{"xywh":"[0,0,300,250]","form":{form}{extra}}}"#),
        )
    }

    #[test]
    fn a_flat_net_dashes_folds_and_bounds_the_saved_source() {
        let net = r#"[{"id":"n","kind":"surface","vertices":[[0,0,0],[1,0,0],[0,1,0],[0,-1,0],[1,1,0],[-1,0,0]],"faces":[[0,1,2],[0,1,3],[1,2,4],[2,0,5]],"net":{"vertices":[[0,0,0],[1,0,0],[0,1,0],[0,0,1]],"faces":[[0,1,2],[0,1,3],[1,2,3],[2,0,3]],"parents":[0,0,0,0],"open":100}}]"#;
        let items = drawn(&card(net, r#","hiddenEdges":"shown""#)).unwrap();
        assert!(
            items
                .iter()
                .any(|item| matches!(item, display::Item::Stroke { dash: Some(_), .. }))
        );
        for bad in [
            net.replace("100", "101"),
            net.replace("[0,0,0,0]", "[0,0,0,4]"),
            net.replace("[0,0,1]", "[0,0,50]"),
        ] {
            assert!(drawn(&card(&bad, "")).is_err());
        }
    }
    #[test]
    fn a_shaded_section_is_painted_before_the_wireframe() {
        let marks = r#","marks":{"$map":{"s":{"order":"a0","element":{"id":"s","type":"shade","on":[{"id":"b0","kind":"cuboid"}],"at":[{"part":0,"corner":0},{"part":0,"corner":2},{"part":0,"corner":6},{"part":0,"corner":4}]}}}}"#;
        let items = drawn(&card(CUBOID, marks)).unwrap();
        assert!(
            matches!(items.first(), Some(display::Item::Fill{color,..}) if (color.alpha()-0.22).abs()<1e-6)
        );
        assert!(
            items
                .iter()
                .any(|item| matches!(item,display::Item::Stroke{color,..} if color.alpha()==1.0))
        );
    }
    #[test]
    fn a_card_paints_hidden_edges_then_edges_then_names() {
        let items = drawn(&card(CUBOID, "")).unwrap();
        let strokes: Vec<(f32, bool, LineCap)> = items
            .iter()
            .filter_map(|item| match item {
                display::Item::Stroke {
                    stroke,
                    color,
                    dash,
                    ..
                } => {
                    assert_eq!(*color, Color::BLACK);
                    Some((stroke.width, dash.is_some(), stroke.line_cap))
                }
                _ => None,
            })
            .collect();
        assert_eq!(
            strokes,
            [(1.4, true, LineCap::Round), (2.0, false, LineCap::Round)]
        );
        let sizes: Vec<f32> = items
            .iter()
            .filter_map(|item| match item {
                display::Item::Glyphs(run) => Some(run.size),
                _ => None,
            })
            .collect();
        assert_eq!(sizes, [14.0; 8]);
    }

    #[test]
    fn a_styled_edge_paints_its_dots_and_parallel_marks() {
        let marks = r#","marks":{"$map":{"s":{"order":"a0","element":{"id":"s","type":"segment","on":[{"id":"b0","kind":"cuboid"}],"from":{"part":0,"corner":0},"to":{"part":0,"corner":1},"style":"dotted","weight":3,"parallel":2}}}}"#;
        let items = drawn(&card(CUBOID, marks)).unwrap();
        let strokes: Vec<_> = items
            .iter()
            .filter_map(|item| match item {
                display::Item::Stroke { stroke, dash, .. } => Some((
                    stroke.width,
                    dash.as_ref().map(|dash| dash.intervals.clone()),
                )),
                _ => None,
            })
            .collect();
        assert!(strokes.contains(&(2.4, Some(vec![1.0, 5.0]))));
        assert!(strokes.contains(&(1.5, None)));
        assert!(drawn(&card(CUBOID, &marks.replace("dotted", "bad"))).is_err());
        assert!(
            drawn(&card(
                CUBOID,
                &marks.replace(r#""weight":3"#, r#""weight":4"#)
            ))
            .is_err()
        );
    }

    #[test]
    fn large_cards_scale_labels_but_keep_wireframe_width_and_dash_intervals() {
        let marks = r#","marks":{"$map":{"t":{"order":"a0","element":{"id":"t","type":"text","on":[{"id":"b0","kind":"cuboid"}],"at":{"part":0,"x":0.35,"y":0.55},"text":"Face"}}}}"#;
        let output = crate::kinds::Frame::of([0.0, 0.0]).scale as f32;
        for (h, scale) in [(250, 1.0), (720, 2.0), (1200, 2.5)] {
            let items = drawn(&item(
                "solid",
                &format!(r#"{{"xywh":"[0,0,1300,{h}]","form":{CUBOID}{marks}}}"#),
            ))
            .unwrap();
            let Some(display::Item::Glyphs(run)) = items.last() else {
                panic!("label drawn last")
            };
            assert!((run.size * run.transform.sx / output - 13.0 * scale).abs() < 1e-5);
            assert_eq!(run.color, export_paper().text);
            let display::Item::Stroke {
                stroke,
                dash: Some(dash),
                transform,
                ..
            } = &items[0]
            else {
                panic!("hidden edges")
            };
            let pen = transform.sx / output;
            assert!((stroke.width * pen - 1.4).abs() < 1e-6);
            assert_eq!(dash.intervals.len(), 2);
            for (interval, expected) in dash.intervals.iter().zip([6.0, 5.0]) {
                assert!((interval * pen - expected).abs() < 1e-6);
            }
        }
    }

    #[test]
    fn labels_take_their_fonts_and_inks() {
        let on = r#"[{"id":"p0","kind":"pyramid"}]"#;
        let marks = format!(
            r#","marks":{{"$map":{{
                "a":{{"order":"a0","element":{{"id":"a","on":{on},"type":"angle","text":"θ",
                    "at":[{{"part":0,"corner":4}},{{"part":0,"corner":0}},{{"part":0,"corner":1}}]}}}},
                "l":{{"order":"a1","element":{{"id":"l","on":{on},"type":"length","text":"5",
                    "at":{{"part":0,"edge":[0,1]}}}}}}}}}}"#
        );
        let items = drawn(&card(
            r#"[{"id":"p0","kind":"pyramid","w":5,"h":6}]"#,
            &marks,
        ))
        .unwrap();
        let runs: Vec<(f32, Color)> = items
            .iter()
            .filter_map(|item| match item {
                display::Item::Glyphs(run) => Some((run.size, run.color)),
                _ => None,
            })
            .collect();
        let (names, labels) = runs.split_at(5);
        assert!(names.iter().all(|&(size, _)| size == 14.0));
        let quiet = Color::from_rgba8(0x1d, 0x1d, 0x1f, 255);
        // In the marks' order: the angle's, then the length's.
        assert_eq!(labels, [(17.0, Color::BLACK), (13.0, quiet)]);
        let resized = marks
            .replace(r#""text":"θ""#, r#""text":"θ","size":24"#)
            .replace(r#""text":"5""#, r#""text":"5","size":30"#);
        let sizes: Vec<_> = drawn(&card(
            r#"[{"id":"p0","kind":"pyramid","w":5,"h":6}]"#,
            &resized,
        ))
        .unwrap()
        .into_iter()
        .filter_map(|item| match item {
            display::Item::Glyphs(run) => Some(run.size),
            _ => None,
        })
        .collect();
        assert_eq!(&sizes[5..], [24.0, 30.0]);
    }

    #[test]
    fn a_turned_card_turns_about_its_middle() {
        let transform = |rotate: f64| {
            let items = drawn(&card(CUBOID, &format!(r#","rotate":{rotate}"#))).unwrap();
            match &items[0] {
                display::Item::Stroke { transform, .. } => *transform,
                _ => panic!("hidden edges first"),
            }
        };
        let middle = |t: tiny_skia::Transform| {
            let mut p = [Point::from_xy(150.0, 125.0)];
            t.map_points(&mut p);
            p[0]
        };
        let (upright, turned) = (transform(0.0), transform(30.0));
        assert!(middle(upright).distance(middle(turned)) < 1e-3);
        assert!(turned.kx != 0.0 && turned.ky != 0.0);
    }

    #[test]
    fn what_the_editor_would_not_draw_is_refused() {
        let refused = |item: &Item| matches!(drawn(item), Err(Refusal::Board(_)));
        assert!(refused(&item("solid", r#"{"xywh":"[0,0,300,250]"}"#)));
        assert!(refused(&card(CUBOID, r#","hiddenEdges":"dotted""#)));
        let mark = r#","marks":{"$map":{"m":{"order":"a0","element":{"id":"m","type":"segment","on":[]}}}}"#;
        assert!(refused(&card(CUBOID, mark)));
    }
}
