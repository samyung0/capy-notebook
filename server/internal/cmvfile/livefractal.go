package cmvfile

// Fractals (the live format's addendum 4): a picture computed per pixel
// from a preset kernel (mandelbrot, julia, newton, or a field's tree), drawn
// by the page on the GPU over a box in the scene. Authors never ship
// shaders: Capy generates them from these fields.

import "fmt"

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
)

var kernels = map[string]bool{"mandelbrot": true, "julia": true, "newton": true, "field": true}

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

// checkFractal refuses a fractal that breaks addendum 4.
func checkFractal(o map[string]any, sliders []string, tree func(string, []string) error) error {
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
		return fmt.Errorf("has a kernel that is not mandelbrot, julia, newton or field")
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

// fractalNodes counts a checked fractal's trees, each evaluated once a move
// (a field's f once per pixel, on the GPU).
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
	}
	return n
}
