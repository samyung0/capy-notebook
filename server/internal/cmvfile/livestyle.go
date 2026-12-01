package cmvfile

// Addendum 2 of the live format (openwiki/films.md, "Live objects"): a live
// object's style from the sliders, and the number kind. Capy's reader runs
// the same check (src/features/films/live.ts).

import (
	"fmt"
	"strings"
)

const (
	// Addendum 2's caps (pending Epo's sign-off): a gradient's stops, a
	// number's "from" names, a glyph's cubics and subpaths, every glyph's
	// JSON together (outside MaxLiveBytes).
	MaxStops          = 16
	MaxFrom           = 4
	MaxGlyphCubics    = 256
	MaxGlyphSubpaths  = 64
	MaxGlyphBytes     = 64 << 10
	maxGlyphSize      = 10  // a glyph's box and points, a number's gap, in scene units
	maxAnchor         = 100 // a number's anchor, in scene units (Capy's FAR)
	glyphChars        = "0123456789.-,+"
	neededGlyphDigits = "0123456789-"
)

var (
	// A styled kind's element variables: a style tree reading one is per
	// element; i and n a slider may not take where its object has a style.
	elements = map[string][]string{
		"riemann": {"i", "n", "x", "y"},
		"field":   {"i", "n", "x", "y", "r"},
	}
	mixes = map[string]bool{"oklab": true, "srgb": true}
	// The outputs a number may read, by the kind that has them.
	outputs = map[string][]string{"area": {"area"}, "riemann": {"sum"}, "point": {"x", "y"}}
)

// checkStyle refuses a style that isn't colours, opacities and a stroke width
// in the sliders (and object o's element variables, but for the width).
func checkStyle(v any, o map[string]any, sliders []string) error {
	style, ok := v.(map[string]any)
	if !ok {
		return fmt.Errorf("is not an object")
	}
	kind, _ := o["kind"].(string)
	names := append(append([]string{}, elements[kind]...), sliders...)
	color := func(key string) error {
		switch c := style[key].(type) {
		case []any:
			if len(c) != 3 {
				break
			}
			for _, t := range c {
				if err := checkTree(t, names); err != nil {
					return fmt.Errorf("%q: %w", key, err)
				}
			}
			return nil
		case map[string]any:
			if mix, ok := c["mix"].(string); !ok || !mixes[mix] {
				return fmt.Errorf("%q mixes neither in oklab nor in srgb", key)
			}
			stops, ok := c["stops"].([]any)
			ok = ok && len(stops) >= 2 && len(stops) <= MaxStops
			for _, stop := range stops {
				rgb, isList := stop.([]any)
				ok = ok && isList && len(rgb) == 3
				for _, x := range rgb {
					f, isNumber := x.(float64)
					ok = ok && isNumber && f >= 0 && f <= 1
				}
			}
			if !ok {
				return fmt.Errorf("%q has not 2–%d stops of three numbers in 0–1", key, MaxStops)
			}
			if err := checkTree(c["t"], names); err != nil {
				return fmt.Errorf("%q: %w", key, err)
			}
			return nil
		}
		return fmt.Errorf("%q is not three trees or a gradient", key)
	}
	_, fill := style["fill"]
	_, stroke := style["stroke"]
	_, colormap := o["colormap"]
	if (kind == "surface" || kind == "surface_uv") && colormap && (fill || stroke) {
		return fmt.Errorf("a surface coloured by its colormap keeps its colours")
	}
	for _, key := range []string{"fill", "stroke"} {
		if _, given := style[key]; given {
			if err := color(key); err != nil {
				return err
			}
		}
	}
	for _, key := range []string{"fill_opacity", "stroke_opacity"} {
		if t, given := style[key]; given {
			if err := checkTree(t, names); err != nil {
				return fmt.Errorf("%q: %w", key, err)
			}
		}
	}
	if t, given := style["stroke_width"]; given {
		if err := checkTree(t, sliders); err != nil {
			return fmt.Errorf("%q: %w", "stroke_width", err)
		}
	}
	return nil
}

// checkNumber refuses a number whose value, outputs, layout or glyphs break
// the format.
func checkNumber(o map[string]any, sliders []string) error {
	names := append([]string{}, sliders...)
	if from, given := o["from"]; given {
		refs, ok := from.(map[string]any)
		if !ok || len(refs) > MaxFrom {
			return fmt.Errorf("has a from that is not up to %d named outputs", MaxFrom)
		}
		for name, r := range refs {
			if !sliderName.MatchString(name) || reserved(name) || contains(sliders, name) {
				return fmt.Errorf("has a from name %s that is not a free variable name", name)
			}
			ref, ok := r.(map[string]any)
			_, isObject := ref["object"].(float64)
			output, isOutput := ref["output"].(string)
			part, hasPart := ref["part"]
			if !ok || !isObject || (hasPart && !isInteger(part, 0, maxPart)) || !isOutput ||
				!contains([]string{"area", "sum", "x", "y"}, output) {
				return fmt.Errorf("has a from %s that is not an object, part and output", name)
			}
			names = append(names, name)
		}
	}
	if !isInteger(o["digits"], 0, maxDigits) {
		return fmt.Errorf("has digits outside 0–%d", maxDigits)
	}
	sign, ok1 := o["sign"].(bool)
	commas, ok2 := o["commas"].(bool)
	if !ok1 || !ok2 {
		return fmt.Errorf("has no sign and commas")
	}
	if gap, ok := o["gap"].(float64); !ok || gap < 0 || gap > maxGlyphSize {
		return fmt.Errorf("has a gap that is not 0–%d units", maxGlyphSize)
	}
	if !numbers(o["anchor"], 2, -maxAnchor, maxAnchor) {
		return fmt.Errorf("has no anchor of two numbers within %d units", maxAnchor)
	}
	edge, ok := o["edge"].([]any)
	if !ok || len(edge) != 2 || !isInteger(edge[0], -1, 1) || !isInteger(edge[1], -1, 1) {
		return fmt.Errorf("has an edge that is not two of -1, 0 and 1")
	}
	needed := neededGlyphDigits
	if o["digits"].(float64) > 0 {
		needed += "."
	}
	if commas {
		needed += ","
	}
	if sign {
		needed += "+"
	}
	if err := checkGlyphs(o["glyphs"], needed); err != nil {
		return err
	}
	if err := checkTree(o["value"], names); err != nil {
		return fmt.Errorf("%q: %w", "value", err)
	}
	return nil
}

// checkGlyphs refuses glyphs that aren't characters a number may draw, each
// a box and whole cubics in subpaths, or that lack one of needed.
func checkGlyphs(v any, needed string) error {
	glyphs, ok := v.(map[string]any)
	if !ok {
		return fmt.Errorf("has no glyphs")
	}
	for _, c := range needed {
		if _, given := glyphs[string(c)]; !given {
			return fmt.Errorf("has no glyph for %q", string(c))
		}
	}
	for c, raw := range glyphs {
		if len([]rune(c)) != 1 || !strings.Contains(glyphChars, c) {
			return fmt.Errorf("has a glyph for %q, not one of %s", c, glyphChars)
		}
		g, ok := raw.(map[string]any)
		if !ok || !numbers(g["box"], 2, 0, maxGlyphSize) {
			return fmt.Errorf("has a glyph %q without a box of two sizes", c)
		}
		points, ok := g["points"].([]any)
		cubics := len(points) / 8
		if !ok || len(points)%8 != 0 || cubics < 1 || cubics > MaxGlyphCubics ||
			!numbers(points, len(points), -maxGlyphSize, maxGlyphSize) {
			return fmt.Errorf("has a glyph %q whose points are not 1–%d cubics within %d units", c, MaxGlyphCubics, maxGlyphSize)
		}
		subpaths, ok := g["subpaths"].([]any)
		if !ok || len(subpaths)%3 != 0 || len(subpaths) < 3 || len(subpaths) > 3*MaxGlyphSubpaths {
			return fmt.Errorf("has a glyph %q without 1–%d subpaths", c, MaxGlyphSubpaths)
		}
		for k := 0; k < len(subpaths); k += 3 {
			first, end, closed := subpaths[k], subpaths[k+1], subpaths[k+2]
			if !isInteger(first, 0, float64(cubics-1)) || !isInteger(end, 0, float64(cubics)) ||
				end.(float64) <= first.(float64) || !isInteger(closed, 0, 1) {
				return fmt.Errorf("has a glyph %q with a subpath that is not [first, end, closed] of its cubics", c)
			}
		}
	}
	return nil
}

// checkOutputs refuses a number reading an output no other live object has.
func checkOutputs(live []any) error {
	for i, raw := range live {
		o := raw.(map[string]any)
		if o["kind"] != "number" {
			continue
		}
		refs, _ := o["from"].(map[string]any)
		for name, r := range refs {
			ref := r.(map[string]any)
			found := false
			for j, other := range live {
				s := other.(map[string]any)
				if j != i && s["object"] == ref["object"] && partOf(s) == partOf(ref) {
					kind, _ := s["kind"].(string)
					found = contains(outputs[kind], ref["output"].(string))
				}
			}
			if !found {
				return invalid("live object %d reads %s from no live object with output %s", i, name, ref["output"])
			}
		}
	}
	return nil
}

func partOf(o map[string]any) float64 {
	if p, ok := o["part"].(float64); ok {
		return p
	}
	return 0
}

// numbers is whether v is n finite numbers in [low, high].
func numbers(v any, n int, low, high float64) bool {
	list, ok := v.([]any)
	if !ok || len(list) != n {
		return false
	}
	for _, x := range list {
		f, ok := x.(float64)
		if !ok || f < low || f > high {
			return false
		}
	}
	return true
}

func contains(list []string, s string) bool {
	for _, x := range list {
		if x == s {
			return true
		}
	}
	return false
}
