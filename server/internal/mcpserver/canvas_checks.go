package mcpserver

import (
	"encoding/json"
	"fmt"
	"math"
)

// Observations only, from this already-authorized page. Never treat a
// schematic as a constraint or assume two nearby points should coincide.
type drawingEnd struct {
	ID       string
	Position []float64
}

type drawingRecord struct {
	ID, Type           string
	Cut, Hidden        bool
	X, Y, W, H, Rotate float64
	Source, Target     drawingEnd
	Form               []map[string]any
	Elements           []json.RawMessage
}

// One plane element, read on its own so a shape this check does not know
// (an ellipse's center is a pair) never hides the rest of the plane.
type drawingElement struct {
	ID, Type, Center string
	Hidden           bool
	Radius           float64
	Coords           json.RawMessage
	Points           []string
	Rule             json.RawMessage
}

const (
	drawingChecksMax = 12
	// A contact further from tangency than this is a secant or a radius,
	// not a tangent drawn slightly off.
	tangencyNearDegrees = 10
	// Points typed to three or four decimals still count as on the circle.
	onCircleTolerance = 2e-3
)

func drawingChecks(records []json.RawMessage) []string {
	// Findings come before dimension listings so a page of solids never
	// pushes a junction or overlap out of the list.
	var findings, listings []string
	report := func(s string) { findings = append(findings, cut(s, 220)) }
	var labels []drawingRecord
	ends := map[[2]float64]string{}
	for _, raw := range records {
		var r drawingRecord
		if json.Unmarshal(raw, &r) != nil {
			var named struct{ ID string }
			if json.Unmarshal(raw, &named) == nil && named.ID != "" {
				report(named.ID + " could not be checked. Inspect with block_id.")
			}
			continue
		}
		if r.Hidden {
			continue
		}
		if r.Cut {
			report(r.ID + " is cut. Inspect with block_id.")
			continue
		}
		switch r.Type {
		case "text":
			if r.Rotate != 0 {
				continue
			}
			for _, l := range labels {
				if r.X < l.X+l.W && l.X < r.X+r.W && r.Y < l.Y+l.H && l.Y < r.Y+r.H {
					report(r.ID + " and " + l.ID + " have overlapping text boxes.")
				}
			}
			labels = append(labels, r)
		case "solid":
			for _, part := range r.Form {
				dimensions := map[string]float64{}
				for k, v := range part {
					if n, ok := v.(float64); ok {
						dimensions[k] = n
					}
				}
				if len(dimensions) > 0 {
					listings = append(listings, cut(fmt.Sprintf("%s part %v (%v) — compare dimensions %s with the question.", r.ID, part["id"], part["kind"], compact(dimensions)), 220))
				}
			}
		case "connector":
			for _, end := range []drawingEnd{r.Source, r.Target} {
				if end.ID != "" || len(end.Position) != 2 {
					continue
				}
				pos := [2]float64(end.Position)
				if other, ok := ends[pos]; ok && other != r.ID {
					report(fmt.Sprintf("%s and %s meet at %v with independent ends. Moving one can break the join.", other, r.ID, pos))
				} else {
					ends[pos] = r.ID
				}
			}
		case "plane":
			checkContacts(r, report)
		}
	}
	checks := append(findings, listings...)
	if len(checks) > drawingChecksMax {
		more := len(checks) - (drawingChecksMax - 1)
		checks = append(checks[:drawingChecksMax-1:drawingChecksMax-1], fmt.Sprintf("%d more observations on this page are not shown. Check fewer records with block_id.", more))
	}
	if checks == nil {
		checks = []string{}
	}
	return checks
}

// A free point on a circle joined to an exterior point might be a
// tangent drawn slightly off. Give the measured angle so the author can
// decide; clear secants and radii are left alone.
func checkContacts(r drawingRecord, report func(string)) {
	var elements []drawingElement
	for _, raw := range r.Elements {
		var e drawingElement
		if json.Unmarshal(raw, &e) == nil && !e.Hidden {
			elements = append(elements, e)
		}
	}
	points := map[string][2]float64{}
	for _, p := range elements {
		var coords []float64
		if p.Type == "point" && len(p.Rule) == 0 && json.Unmarshal(p.Coords, &coords) == nil && len(coords) == 2 {
			points[p.ID] = [2]float64(coords)
		}
	}
	for _, circle := range elements {
		o, ok := points[circle.Center]
		if circle.Type != "circle" || !ok || circle.Radius <= 0 {
			continue
		}
		for _, line := range elements {
			if line.Type != "segment" || len(line.Points) != 2 {
				continue
			}
			for i, id := range line.Points {
				p, hasP := points[id]
				x, hasX := points[line.Points[1-i]]
				if !hasP || !hasX || math.Hypot(x[0]-o[0], x[1]-o[1]) <= circle.Radius {
					continue
				}
				u, v := p[0]-o[0], p[1]-o[1]
				if math.Abs(math.Hypot(u, v)-circle.Radius) > onCircleTolerance*circle.Radius {
					continue
				}
				dx, dy := x[0]-p[0], x[1]-p[1]
				delta := math.Atan2(math.Abs(u*dx+v*dy), math.Abs(u*dy-v*dx)) * 180 / math.Pi
				if delta >= tangencyNearDegrees {
					continue
				}
				report(fmt.Sprintf("%s segment %s at %s on %s is %.4f° from tangency. Use a touch rule if intended.", r.ID, line.ID, id, circle.ID, delta))
			}
		}
	}
}
