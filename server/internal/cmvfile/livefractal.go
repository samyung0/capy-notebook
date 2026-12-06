package cmvfile

// Fractals (the live format's addendums 4 and 5): a picture computed per
// pixel from a preset kernel (mandelbrot, julia, newton, or a field's tree)
// or the film's own complex formula (iterate), drawn by the page on the GPU
// over a box in the scene. Authors never ship shaders: Capy generates them
// from these fields.

import (
	"fmt"
	"math"
	"math/bits"
)

const (
	// Addendum 4 (pending Epo's sign-off): an iterating kernel's
	// iterations, the colours a fractal mixes, a Newton polynomial's
	// coefficients (degree 2–8), an escape kernel's power and its colour
	// cycle in iterations.
	MaxIterations   = 2000
	MaxColors       = 16
	MaxCoefficients = 9
	MaxPower        = 8
	maxFar          = 100 // Capy's FAR, in scene units

	// Addendum 5 (Epo 2026-12-03, D1 and D3): an iterate fractal's complex
	// trees' nodes and a power's exponent; its escape radius, convergence
	// ε and the GPU work of its settle draw per pixel (pending Epo's
	// sign-off, bench/manim/reports/2026-12-03-iterate-gpu-cost.md).
	MaxComplexNodes = 64
	MaxExponent     = 16
	MaxEscape       = 1e4
	MinConverge     = 1e-10
	MaxConverge     = 1e-2
	MaxGPUWork      = 160000
	loopCost        = 25 // one iteration's own test and loop
)

var (
	kernels = map[string]bool{"mandelbrot": true, "julia": true, "newton": true, "field": true, "iterate": true}
	// An iterate fractal's complex ops: no ln, sqrt, arg or real powers
	// (their branch cuts land differently in f32 and f64).
	complexArity = map[string]int{
		"+": 0, "*": 0, "-": 2, "/": 2, "^": 2, "neg": 1,
		"re": 1, "im": 1, "conj": 1, "abs": 1,
		"exp": 1, "sin": 1, "cos": 1, "sinh": 1, "cosh": 1,
	}
	// Each complex op's GPU cost in complex adds (the rest cost 1).
	complexCost = map[string]float64{"*": 2, "/": 4, "exp": 11, "sin": 16, "cos": 16, "sinh": 16, "cosh": 16}
)

// isColor is whether v is [r, g, b] in 0–1.
func isColor(v any) bool {
	c, ok := v.([]any)
	if !ok || len(c) != 3 {
		return false
	}
	for _, x := range c {
		if f, ok := x.(float64); !ok || f < 0 || f > 1 {
			return false
		}
	}
	return true
}

// checkFractal refuses a fractal that breaks addendum 4 (or 5, an
// iterate's); own names a kind's own variables (a slider may not take one).
func checkFractal(o map[string]any, sliders []string, ranges map[string][2]float64,
	tree func(string, []string) error, own func(...string) []string) error {
	treesOf := func(v any, n int, what string, names []string) error {
		list, ok := v.([]any)
		if !ok || len(list) != n {
			return fmt.Errorf("has %s that is not %d trees", what, n)
		}
		for _, t := range list {
			if err := checkTree(t, names); err != nil {
				return fmt.Errorf("%s: %w", what, err)
			}
		}
		return nil
	}
	kernel, _ := o["kernel"].(string)
	if !kernels[kernel] {
		return fmt.Errorf("has a kernel that is not mandelbrot, julia, newton, field or iterate")
	}
	if _, styled := o["style"]; styled {
		return fmt.Errorf("has a style (a fractal's colours are its own)")
	}
	b, ok := o["box"].([]any)
	if !ok || len(b) != 4 || !isRange(b[:2]) || !isRange(b[2:]) {
		return fmt.Errorf("has no box [x0, x1, y0, y1]")
	}
	for _, x := range b {
		if f := x.(float64); f < -maxFar || f > maxFar {
			return fmt.Errorf("has a box past %d scene units", maxFar)
		}
	}
	if err := treesOf(o["window"], 4, "a window", sliders); err != nil {
		return err
	}
	colors, ok := o["colors"].([]any)
	if !ok || len(colors) < 2 || len(colors) > MaxColors {
		return fmt.Errorf("has colors that are not 2–%d", MaxColors)
	}
	for _, c := range colors {
		if !isColor(c) {
			return fmt.Errorf("has a colour that is not [r, g, b] in 0–1")
		}
	}
	if !isColor(o["inside"]) {
		return fmt.Errorf("has an inside that is not [r, g, b] in 0–1")
	}
	if kernel == "field" {
		if !isRange(o["range"]) {
			return fmt.Errorf("has no range [lo, hi]")
		}
		return tree("f", append([]string{"x", "y"}, sliders...))
	}
	if !isInteger(o["iterations"], 1, MaxIterations) {
		return fmt.Errorf("has iterations outside 1–%d", MaxIterations)
	}
	if kernel == "iterate" {
		own("z", "c", "p", "w", "i", "re", "im", "conj")
		return checkIterate(o, sliders, ranges)
	}
	if kernel == "newton" {
		cs, ok := o["coefficients"].([]any)
		if !ok || len(cs) < 3 || len(cs) > MaxCoefficients {
			return fmt.Errorf("has coefficients that are not 3–%d", MaxCoefficients)
		}
		for _, c := range cs {
			if err := treesOf(c, 2, "a coefficient", sliders); err != nil {
				return err
			}
		}
		return nil
	}
	if !isInteger(o["power"], 2, MaxPower) {
		return fmt.Errorf("has a power outside 2–%d", MaxPower)
	}
	if cycle, ok := o["cycle"].(float64); !ok || cycle <= 0 || cycle > MaxIterations {
		return fmt.Errorf("has a cycle that is not above 0 and at most %d", MaxIterations)
	}
	if kernel == "julia" {
		return treesOf(o["c"], 2, "a c", sliders)
	}
	return nil
}

// whole is whether v is a whole number in [low, high], or a slider whose
// range lies in it (read rounded).
func whole(v any, low, high float64, ranges map[string][2]float64) bool {
	if name, ok := v.(string); ok {
		r, ok := ranges[name]
		return ok && r[0] >= low && r[1] <= high
	}
	return isInteger(v, low, high)
}

// powerSteps is square and multiply's multiplications for x^e.
func powerSteps(e uint) int {
	if e == 0 {
		return 0
	}
	return bits.Len(e) + bits.OnesCount(e) - 1
}

// stepCost is a checked complex tree's GPU cost per evaluation, in about
// complex adds: `^` squares and multiplies at its costliest exponent (a
// slider's range rounded half to even, as the shader rounds; 15 costs more
// than 16).
func stepCost(tree any, ranges map[string][2]float64) float64 {
	n, ok := tree.([]any)
	if !ok {
		return 0
	}
	op, args := n[0].(string), n[1:]
	if op == "^" {
		lo, hi := uint(0), uint(0)
		if name, ok := args[1].(string); ok {
			lo, hi = uint(math.RoundToEven(ranges[name][0])), uint(math.RoundToEven(ranges[name][1]))
		} else {
			lo = uint(args[1].(float64))
			hi = lo
		}
		steps := 0
		for e := lo; e <= hi; e++ {
			steps = max(steps, powerSteps(e))
		}
		return stepCost(args[0], ranges) + complexCost["*"]*float64(steps)
	}
	sum := 0.0
	for _, a := range args {
		sum += stepCost(a, ranges)
	}
	each, ok := complexCost[op]
	if !ok {
		each = 1
	}
	times := 1.0
	if op == "+" || op == "*" {
		times = float64(len(args) - 1)
	}
	return sum + each*times
}

// checkPowers refuses a checked complex tree's `^` to anything but a whole
// number or a slider within 0–MaxExponent.
func checkPowers(tree any, ranges map[string][2]float64) error {
	n, ok := tree.([]any)
	if !ok {
		return nil
	}
	if n[0] == "^" && !whole(n[2], 0, MaxExponent, ranges) {
		return fmt.Errorf("a power is not to a whole number or a slider within 0–%d", MaxExponent)
	}
	for _, a := range n[1:] {
		if err := checkPowers(a, ranges); err != nil {
			return err
		}
	}
	return nil
}

// checkIterate refuses an iterate fractal that breaks addendum 5.
func checkIterate(o map[string]any, sliders []string, ranges map[string][2]float64) error {
	plane := append([]string{"p", "i"}, sliders...)
	step := append([]string{"z", "c", "w"}, plane...)
	for _, f := range []struct {
		key   string
		names []string
	}{{"z0", plane}, {"c", plane}, {"step", step}} {
		err := checkTreeOf(o[f.key], f.names, complexArity, MaxComplexNodes)
		if err == nil {
			err = checkPowers(o[f.key], ranges)
		}
		if err != nil {
			return fmt.Errorf("%q: %w", f.key, err)
		}
	}
	if cycle, ok := o["cycle"].(float64); !ok || cycle <= 0 || cycle > MaxIterations {
		return fmt.Errorf("has a cycle that is not above 0 and at most %d", MaxIterations)
	}
	stop, ok := o["stop"].(map[string]any)
	if !ok {
		return fmt.Errorf("has no stop")
	}
	degree, hasDegree := o["degree"]
	if r, escapes := stop["escape"]; escapes {
		if len(stop) != 1 {
			return fmt.Errorf("has a stop of escape and more")
		}
		if f, ok := r.(float64); !ok || f < 2 || f > MaxEscape {
			return fmt.Errorf("has an escape radius outside 2–%g", float64(MaxEscape))
		}
		if hasDegree && !whole(degree, 2, MaxExponent, ranges) {
			return fmt.Errorf("has a degree that is not a whole number or a slider within 2–%d", MaxExponent)
		}
	} else {
		if c := stop["color"]; len(stop) != 2 || (c != "angle" && c != "count") {
			return fmt.Errorf("has a stop that is not escape, nor converge with color angle or count")
		}
		if e, ok := stop["converge"].(float64); !ok || e < MinConverge || e > MaxConverge {
			return fmt.Errorf("has a converge outside %g–%g", MinConverge, MaxConverge)
		}
		if hasDegree {
			return fmt.Errorf("has a degree but converges")
		}
	}
	if o["iterations"].(float64)*(stepCost(o["step"], ranges)+loopCost) > MaxGPUWork {
		return fmt.Errorf("has a step and iterations past %d GPU units a pixel", MaxGPUWork)
	}
	return nil
}

// fractalNodes counts a checked fractal's trees, each evaluated once a move
// (a field's f and an iterate's trees once per pixel, on the GPU).
func fractalNodes(o map[string]any) float64 {
	n := sumNodes(o["window"])
	switch o["kernel"] {
	case "julia":
		n += sumNodes(o["c"])
	case "newton":
		for _, c := range o["coefficients"].([]any) {
			n += sumNodes(c)
		}
	case "field":
		n += nodes(o["f"])
	case "iterate":
		n += nodes(o["z0"]) + nodes(o["c"]) + nodes(o["step"])
		if _, given := o["degree"]; given {
			n++
		}
	}
	return n
}
