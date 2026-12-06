package cmvfile

// A drawn film's live objects: the header's "sliders" (values its viewer may
// set) and "live" (objects the player draws again from them, each as
// expression trees). The format is shared by the exporter, ManimGX's player
// and Capy (openwiki/films.md, "Live objects"); Capy's reader runs the same
// check (src/features/films/live.ts), and both read testdata/live-vectors.json.

import (
	"bytes"
	"encoding/json"
	"fmt"
	"math"
	"regexp"
	"unicode/utf8"
)

const (
	MaxSliders = 8
	MaxLive    = 64
	MaxNodes   = 512 // every array, number and name
	MaxDepth   = 32  // a lone leaf is 1 deep
	MaxSamples = 10000
	MaxHide    = 1000
	// Rungs 4 and 5 (pending Epo's sign-off): an implicit curve's fine cells,
	// a field's arrows, streamlines and their steps, a surface's cells.
	MaxImplicitCells = 200
	MaxImplicitGrid  = 20000
	MaxArrows        = 30
	MaxLines         = 60
	MaxSteps         = 200
	MaxSurfaceCells  = 100
	// MaxArrowSize bounds a field's tip and shaft width, in scene units.
	MaxArrowSize = 10
	// MaxLiveBytes bounds "sliders" and "live" together, as compact JSON
	// (a number's glyphs apart: MaxGlyphBytes).
	MaxLiveBytes = 32 << 10

	// MaxWork bounds one slider move's worst case over every live object, in
	// tree nodes evaluated (liveWork; Epo 2026-12-01).
	MaxWork = 4000000
	// An implicit curve's evaluations per fine cell counted (Epo 2026-12-01,
	// x5): its worst is 10 (its corner, four halvings on each of two crossed
	// edges and a saddle's middle), but the coarse pass leaves most cells
	// untouched; the busiest curve measured took 4.7 (a circle 0.36).
	implicitEvaluations = 5
	// The Riemann rectangles Capy draws at most, whatever n comes to.
	maxRectangles = 1000

	maxLabel  = 40
	maxDigits = 6
	maxPart   = 1<<32 - 1
)

var (
	sliderName = regexp.MustCompile(`^[a-z][a-z0-9_]{0,15}$`)
	// Each op's argument count; 0 is two or more.
	arity = map[string]int{
		"+": 0, "*": 0, "-": 2, "/": 2, "^": 2, "neg": 1,
		"sin": 1, "cos": 1, "tan": 1, "asin": 1, "acos": 1, "atan": 1,
		"sinh": 1, "cosh": 1, "tanh": 1, "exp": 1, "ln": 1, "log": 1,
		"sqrt": 1, "abs": 1, "floor": 1, "ceil": 1, "sign": 1,
		"atan2": 2, "pow": 2, "min": 2, "max": 2,
	}
	constants = map[string]bool{"pi": true, "e": true}
	rules     = map[string]bool{"left": true, "right": true, "mid": true}
)

func reserved(name string) bool {
	_, op := arity[name]
	return op || constants[name] || name == "x" || name == "y" || name == "t"
}

func isInteger(v any, low, high float64) bool {
	f, ok := v.(float64)
	return ok && f == math.Trunc(f) && f >= low && f <= high
}

// isRange is whether v is [lo, hi], finite, lo < hi.
func isRange(v any) bool {
	r, ok := v.([]any)
	if !ok || len(r) != 2 {
		return false
	}
	lo, ok1 := r[0].(float64)
	hi, ok2 := r[1].(float64)
	return ok1 && ok2 && lo < hi
}

// jsonBytes is v's size as compact JSON, written as JavaScript's
// JSON.stringify writes it (Capy's reader measures it so).
func jsonBytes(v any) (int, error) {
	var b bytes.Buffer
	e := json.NewEncoder(&b)
	e.SetEscapeHTML(false)
	if err := e.Encode(v); err != nil {
		return 0, err
	}
	return b.Len() - 1, nil // the encoder's newline
}

// checkLive refuses sliders and live objects that break the format. Absent
// fields are empty lists; objects are the ids of the film's tagged objects
// (the header's "objects"), and slides how many slides it has.
func checkLive(rawSliders, rawLive json.RawMessage, objects map[float64]bool, slides int) error {
	var sliders, live any
	if len(rawSliders) == 0 {
		rawSliders = json.RawMessage("[]")
	}
	if len(rawLive) == 0 {
		rawLive = json.RawMessage("[]")
	}
	if json.Unmarshal(rawSliders, &sliders) != nil || json.Unmarshal(rawLive, &live) != nil {
		return invalid("the sliders or live objects have a number past float64")
	}
	ss, ok1 := sliders.([]any)
	ls, ok2 := live.([]any)
	if !ok1 || !ok2 {
		return invalid("sliders and live are not lists")
	}
	if len(ss) > MaxSliders {
		return invalid("more than %d sliders", MaxSliders)
	}
	if len(ls) > MaxLive {
		return invalid("more than %d live objects", MaxLive)
	}
	// a number's glyphs count apart
	bare := make([]any, len(ls))
	glyphBytes := 0
	for i, o := range ls {
		bare[i] = o
		fields, ok := o.(map[string]any)
		if glyphs, given := fields["glyphs"]; ok && given {
			n, err := jsonBytes(glyphs)
			if err != nil {
				return invalid("a number's glyphs are not JSON")
			}
			glyphBytes += n
			rest := map[string]any{}
			for k, v := range fields {
				if k != "glyphs" {
					rest[k] = v
				}
			}
			bare[i] = rest
		}
	}
	n1, err1 := jsonBytes(ss)
	n2, err2 := jsonBytes(bare)
	if err1 != nil || err2 != nil || n1+n2 > MaxLiveBytes {
		return invalid("sliders and live take more than %d bytes", MaxLiveBytes)
	}
	if glyphBytes > MaxGlyphBytes {
		return invalid("numbers' glyphs take more than %d bytes", MaxGlyphBytes)
	}
	var names []string
	ranges := map[string][2]float64{}
	for i, s := range ss {
		name, err := checkSlider(s, slides)
		if err != nil {
			return invalid("slider %d %s", i, err)
		}
		for _, n := range names {
			if n == name {
				return invalid("two sliders are named %s", name)
			}
		}
		names = append(names, name)
		f := s.(map[string]any)
		ranges[name] = [2]float64{f["min"].(float64), f["max"].(float64)}
	}
	parts := map[[2]float64]bool{}
	for i, o := range ls {
		fields, err := checkObject(o, names, ranges)
		if err != nil {
			return invalid("live object %d %s", i, err)
		}
		object, ok := fields["object"].(float64)
		if !ok || !objects[object] {
			return invalid("live object %d names an object the film does not have", i)
		}
		part, given := fields["part"]
		if !given {
			part = 0.0
		} else if !isInteger(part, 0, maxPart) {
			return invalid("live object %d has a part that is not a record index", i)
		}
		if hide, given := fields["hide"]; given && !hides(hide, part.(float64)) {
			return invalid("live object %d hides parts that are not up to %d other record indexes", i, MaxHide)
		}
		key := [2]float64{object, part.(float64)}
		if parts[key] {
			return invalid("two live objects draw %v:%v", key[0], key[1])
		}
		parts[key] = true
	}
	work := 0.0
	for _, o := range ls {
		work += liveWork(o.(map[string]any))
	}
	if work > MaxWork {
		return invalid("live objects evaluate more than %d tree nodes a move", MaxWork)
	}
	return checkOutputs(ls)
}

func nodes(tree any) float64 {
	node, ok := tree.([]any)
	if !ok {
		return 1
	}
	n := 1.0
	for _, t := range node[1:] {
		n += nodes(t)
	}
	return n
}

func sumNodes(trees any) float64 {
	n := 0.0
	for _, t := range trees.([]any) {
		n += nodes(t)
	}
	return n
}

// liveWork is a checked live object's worst case for one slider move: each
// tree's nodes times how often its builder evaluates it; a style's trees once
// per element (a Riemann sum's rectangles, a field's arrows).
func liveWork(o map[string]any) float64 {
	cells := func(v any) float64 {
		g := v.([]any)
		return g[0].(float64) * g[1].(float64)
	}
	corners := func(v any) float64 {
		g := v.([]any)
		return (g[0].(float64) + 1) * (g[1].(float64) + 1)
	}
	elements, work := 1.0, 0.0
	switch o["kind"] {
	case "point":
		work = sumNodes(o["at"])
	case "graph", "area":
		work = o["samples"].(float64) * nodes(o["y"])
	case "curve":
		work = o["samples"].(float64) * sumNodes(o["xy"])
	case "riemann":
		elements = maxRectangles
		work = nodes(o["n"]) + elements*nodes(o["y"])
	case "implicit":
		work = implicitEvaluations * cells(o["grid"]) * nodes(o["f"])
	case "field":
		elements = cells(o["arrows"])
		work = elements * (sumNodes(o["uv"]) + nodes(o["length"]))
	case "stream":
		work = cells(o["lines"]) * o["steps"].(float64) * sumNodes(o["uv"])
	case "surface":
		work = corners(o["grid"]) * nodes(o["z"])
	case "surface_uv":
		work = corners(o["grid"]) * sumNodes(o["xyz"])
	case "number":
		work = nodes(o["value"])
	case "lsystem":
		// its trees once, then each letter of its longest string and each step drawn
		longest, steps := lsystemGrowth(o["axiom"].(string), stringRules(o["rules"]), int(o["max_depth"].(float64)))
		work = nodes(o["depth"]) + nodes(o["angle"]) + nodes(o["step"]) + nodes(o["heading"]) + sumNodes(o["start"]) + longest + steps
	case "ifs":
		// its trees once, then each iteration of the chaos game
		for _, m := range o["maps"].([]any) {
			work += sumNodes(m)
		}
		work += sumNodes(o["weights"]) + ifsIteration*(o["skip"].(float64)+o["points"].(float64))
	case "fractal":
		work = fractalNodes(o)
	}
	if style, ok := o["style"].(map[string]any); ok {
		work += elements * styleNodes(style)
	}
	return work
}

// styleNodes counts every tree of a checked style.
func styleNodes(style map[string]any) float64 {
	n := 0.0
	for _, key := range []string{"fill", "stroke"} {
		switch c := style[key].(type) {
		case []any:
			n += sumNodes(c)
		case map[string]any:
			n += nodes(c["t"])
		}
	}
	for _, key := range []string{"fill_opacity", "stroke_opacity", "stroke_width"} {
		if t, ok := style[key]; ok {
			n += nodes(t)
		}
	}
	return n
}

// hides is whether v is up to MaxHide unique record indexes other than part.
func hides(v any, part float64) bool {
	list, ok := v.([]any)
	if !ok || len(list) > MaxHide {
		return false
	}
	seen := map[float64]bool{}
	for _, h := range list {
		if !isInteger(h, 0, maxPart) || h.(float64) == part || seen[h.(float64)] {
			return false
		}
		seen[h.(float64)] = true
	}
	return true
}

func checkSlider(v any, slides int) (string, error) {
	s, ok := v.(map[string]any)
	if !ok {
		return "", fmt.Errorf("is not an object")
	}
	name, ok := s["name"].(string)
	if !ok || !sliderName.MatchString(name) || reserved(name) {
		return "", fmt.Errorf("has a name that is not a free variable name")
	}
	if label, ok := s["label"].(string); !ok || utf8.RuneCountInString(label) > maxLabel {
		return "", fmt.Errorf("has a label that is not text of %d characters at most", maxLabel)
	}
	low, ok1 := s["min"].(float64)
	high, ok2 := s["max"].(float64)
	if !ok1 || !ok2 || low >= high {
		return "", fmt.Errorf("has no finite min below its max")
	}
	if value, ok := s["value"].(float64); !ok || value < low || value > high {
		return "", fmt.Errorf("has a value outside its range")
	}
	if !isInteger(s["digits"], 0, maxDigits) {
		return "", fmt.Errorf("has digits outside 0–%d", maxDigits)
	}
	if section, given := s["section"]; given && !isInteger(section, 0, float64(slides-1)) {
		return "", fmt.Errorf("is on a slide the film does not have")
	}
	return name, nil
}

func checkObject(v any, sliders []string, ranges map[string][2]float64) (map[string]any, error) {
	o, ok := v.(map[string]any)
	if !ok {
		return nil, fmt.Errorf("is not an object")
	}
	surface := o["kind"] == "surface" || o["kind"] == "surface_uv"
	mapped := o["kind"] != "style" && o["kind"] != "number" && o["kind"] != "fractal"
	if mapped && !isMap(o["map"], surface) {
		if surface {
			return nil, fmt.Errorf("has no 3D map of twelve finite numbers")
		}
		return nil, fmt.Errorf("has no 2D map of six finite numbers")
	}
	// a kind's own variables come first; a slider may not take one's name
	var shadowed string
	own := func(names ...string) []string {
		for _, s := range sliders {
			for _, n := range names {
				if s == n {
					shadowed = n
				}
			}
		}
		return append(names, sliders...)
	}
	tree := func(field string, names []string) error {
		if err := checkTree(o[field], names); err != nil {
			return fmt.Errorf("%q: %w", field, err)
		}
		return nil
	}
	trees := func(field string, n int, names []string) error {
		p, ok := o[field].([]any)
		if !ok || len(p) != n {
			if n == 3 {
				return fmt.Errorf("has no %q of three trees", field)
			}
			return fmt.Errorf("has no %q pair of trees", field)
		}
		for _, t := range p {
			if err := checkTree(t, names); err != nil {
				return fmt.Errorf("%q: %w", field, err)
			}
		}
		return nil
	}
	pair := func(field string, names []string) error { return trees(field, 2, names) }
	box := func(a, b string) error {
		if !isRange(o[a]) {
			return fmt.Errorf("has no %s range", a)
		}
		if !isRange(o[b]) {
			return fmt.Errorf("has no %s range", b)
		}
		return nil
	}
	samples := func() error {
		if !isInteger(o["samples"], 2, MaxSamples) {
			return fmt.Errorf("has samples outside 2–%d", MaxSamples)
		}
		return nil
	}
	var err error
	switch o["kind"] {
	case "point":
		err = pair("at", sliders)
	case "graph", "area":
		if !isRange(o["x"]) {
			return nil, fmt.Errorf("has no x range")
		}
		if err = samples(); err == nil {
			err = tree("y", own("x"))
		}
	case "curve":
		if !isRange(o["t"]) {
			return nil, fmt.Errorf("has no t range")
		}
		if err = samples(); err == nil {
			err = pair("xy", own("t"))
		}
	case "riemann":
		if !isRange(o["x"]) {
			return nil, fmt.Errorf("has no x range")
		}
		if rule, ok := o["rule"].(string); !ok || !rules[rule] {
			return nil, fmt.Errorf("has a rule that is not left, right or mid")
		}
		if err = tree("n", sliders); err == nil {
			err = tree("y", own("x"))
		}
	case "implicit":
		if err = box("x", "y"); err == nil {
			nx, ny, ok := grid(o["grid"], 2, MaxImplicitCells)
			if !ok || nx*ny > MaxImplicitGrid {
				return nil, fmt.Errorf("has a grid that is not 2–%d cells each way, %d in all", MaxImplicitCells, MaxImplicitGrid)
			}
			err = tree("f", own("x", "y"))
		}
	case "field":
		if err = box("x", "y"); err == nil {
			if _, _, ok := grid(o["arrows"], 1, MaxArrows); !ok {
				return nil, fmt.Errorf("has arrows that are not 1–%d each way", MaxArrows)
			}
			if !size(o["tip"]) || !size(o["width"]) {
				return nil, fmt.Errorf("has a tip or width that is not above 0 and at most %d", MaxArrowSize)
			}
			if err = pair("uv", own("x", "y")); err == nil {
				err = tree("length", own("r"))
			}
		}
	case "stream":
		if err = box("x", "y"); err == nil {
			nx, ny, ok := grid(o["lines"], 1, MaxLines)
			if !ok || nx*ny > MaxLines {
				return nil, fmt.Errorf("has lines that are not %d in all", MaxLines)
			}
			if dt, ok := o["dt"].(float64); !ok || dt <= 0 {
				return nil, fmt.Errorf("has a dt that is not above 0")
			}
			if !isInteger(o["steps"], 1, MaxSteps) {
				return nil, fmt.Errorf("has steps outside 1–%d", MaxSteps)
			}
			b, ok := o["box"].([]any)
			if !ok || len(b) != 4 || !isRange(b[:2]) || !isRange(b[2:]) {
				return nil, fmt.Errorf("has no box [x0, x1, y0, y1]")
			}
			err = pair("uv", own("x", "y"))
		}
	case "surface", "surface_uv":
		a, b, field, n := "x", "y", "z", 1
		if o["kind"] == "surface_uv" {
			a, b, field, n = "u", "v", "xyz", 3
		}
		if err = box(a, b); err == nil {
			if _, _, ok := grid(o["grid"], 1, MaxSurfaceCells); !ok {
				return nil, fmt.Errorf("has a grid that is not 1–%d cells each way", MaxSurfaceCells)
			}
			if c, given := o["colormap"]; given && !isRange(c) {
				return nil, fmt.Errorf("has a colormap that is not a range")
			}
			if n == 1 {
				err = tree(field, own(a, b))
			} else {
				err = trees(field, n, own(a, b))
			}
		}
	case "style":
		if _, given := o["style"]; !given {
			return nil, fmt.Errorf("has no style")
		}
	case "number":
		err = checkNumber(o, sliders)
	case "lsystem", "ifs":
		err = checkDesign(o, sliders, tree)
	case "fractal":
		err = checkFractal(o, sliders, ranges, tree, own)
	default:
		return nil, fmt.Errorf("has a kind this player does not draw")
	}
	style, styled := o["style"]
	if err == nil && (styled || o["kind"] == "style") {
		if e := checkStyle(style, o, sliders); e != nil {
			err = fmt.Errorf("\"style\": %w", e)
		}
		if _, ok := elements[o["kind"].(string)]; ok && styled {
			own("i", "n")
		}
	}
	if err == nil && shadowed != "" {
		err = fmt.Errorf("has a slider named %s, its own variable", shadowed)
	}
	return o, err
}

// isMap is whether v is the 2D map's six finite numbers, or the 3D map's twelve.
func isMap(v any, threeD bool) bool {
	m, ok := v.([]any)
	if !ok || (len(m) != 6 && !threeD) || (len(m) != 12 && threeD) {
		return false
	}
	for _, x := range m {
		if _, ok := x.(float64); !ok {
			return false
		}
	}
	return true
}

// grid is v as [nx, ny], each a whole number in [low, high].
func grid(v any, low, high float64) (float64, float64, bool) {
	g, ok := v.([]any)
	if !ok || len(g) != 2 || !isInteger(g[0], low, high) || !isInteger(g[1], low, high) {
		return 0, 0, false
	}
	return g[0].(float64), g[1].(float64), true
}

// size is whether v is a length above 0 and at most MaxArrowSize.
func size(v any) bool {
	f, ok := v.(float64)
	return ok && f > 0 && f <= MaxArrowSize
}

// checkTree refuses a tree that isn't a number, a name in names (or a
// constant), or [op, args...] with op's argument count, past MaxNodes nodes
// or MaxDepth deep (a lone leaf is 1 deep).
func checkTree(tree any, names []string) error {
	return checkTreeOf(tree, names, arity, MaxNodes)
}

// checkTreeOf is checkTree over ops and at most most nodes.
func checkTreeOf(tree any, names []string, ops map[string]int, most int) error {
	nodes := 0
	var walk func(node any, depth int) error
	walk = func(node any, depth int) error {
		nodes++
		if nodes > most {
			return fmt.Errorf("a tree has more than %d nodes", most)
		}
		if depth > MaxDepth {
			return fmt.Errorf("a tree is deeper than %d", MaxDepth)
		}
		switch n := node.(type) {
		case float64:
			return nil
		case string:
			if constants[n] {
				return nil
			}
			for _, name := range names {
				if n == name {
					return nil
				}
			}
			return fmt.Errorf("%q is not a variable there", n)
		case []any:
			op, ok := "", len(n) > 0
			if ok {
				op, ok = n[0].(string)
			}
			if !ok {
				break
			}
			want, ok := ops[op]
			if !ok {
				return fmt.Errorf("%q is not an op", op)
			}
			args := n[1:]
			if (want == 0 && len(args) < 2) || (want > 0 && len(args) != want) {
				return fmt.Errorf("%q takes the wrong number of arguments", op)
			}
			for _, arg := range args {
				if err := walk(arg, depth+1); err != nil {
					return err
				}
			}
			return nil
		}
		return fmt.Errorf("a tree node is not a number, a name or [op, ...args]")
	}
	return walk(tree, 1)
}
