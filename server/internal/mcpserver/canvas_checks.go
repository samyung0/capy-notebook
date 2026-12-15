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
	Elements           []struct {
		ID, Type, Center string
		Radius           float64
		Coords           json.RawMessage
		Points           []string
		Rule             json.RawMessage
	}
}

func drawingChecks(records []json.RawMessage) []string {
	checks := []string{}
	report := func(s string) {
		if len(checks) < 12 {
			checks = append(checks, cut(s, 220))
		}
	}
	var labels []drawingRecord
	ends := map[[2]float64]string{}
	for _, raw := range records {
		var r drawingRecord
		if json.Unmarshal(raw, &r) != nil || r.Hidden {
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
					report(fmt.Sprintf("%s part %v (%v) — compare dimensions %s with the question.", r.ID, part["id"], part["kind"], compact(dimensions)))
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
	return checks
}

// A free point on a circle joined to an exterior point might be a
// tangent. Give the measured angle so the author can decide.
func checkContacts(r drawingRecord, report func(string)) {
	points := map[string][2]float64{}
	for _, p := range r.Elements {
		var coords []float64
		if p.Type == "point" && len(p.Rule) == 0 && json.Unmarshal(p.Coords, &coords) == nil && len(coords) == 2 {
			points[p.ID] = [2]float64(coords)
		}
	}
	for _, circle := range r.Elements {
		o, ok := points[circle.Center]
		if circle.Type != "circle" || !ok || circle.Radius <= 0 {
			continue
		}
		for _, line := range r.Elements {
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
				if math.Abs(math.Hypot(u, v)-circle.Radius) > 1e-6*circle.Radius {
					continue
				}
				dx, dy := x[0]-p[0], x[1]-p[1]
				delta := math.Atan2(math.Abs(u*dx+v*dy), math.Abs(u*dy-v*dx)) * 180 / math.Pi
				report(fmt.Sprintf("%s segment %s at %s on %s is %.4f° from tangency. Use a touch rule if intended.", r.ID, line.ID, id, circle.ID, delta))
			}
		}
	}
}
