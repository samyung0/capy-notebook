package cmvfile

// Designs (the live format's addendum 3): an L-system the player expands and
// draws with a turtle, and an IFS's point cloud from the chaos game. An
// L-system's growth is counted without expanding it: each letter's rule gives
// the counts of the next depth (its counts' matrix), so a design whose string
// or drawn steps explode by its max_depth is refused here.

import (
	"fmt"
	"math"
	"sort"
)

const (
	// Addendum 3 (pending Epo's sign-off): an L-system's rules, the letters
	// of its axiom and of each rule, its deepest depth, and the string and
	// drawn steps (F, G) it may grow to at any depth up to that; an IFS's
	// maps, its points and the iterations it skips first.
	MaxRules         = 16
	MaxSymbols       = 64
	MaxDepthDrawn    = 12
	MaxLSystemLength = 200_000
	MaxLSystemSteps  = 20_000
	MaxMaps          = 8
	MaxIFSPoints     = 100_000
	MaxIFSSkip       = 1000

	// ifsIteration is one chaos-game iteration's share of the per-move
	// budget (liveWork), in tree nodes (pending Epo's sign-off).
	ifsIteration = 4

	// saturated is where counts stop growing: past every cap, exact in a
	// float64.
	saturated = 1e15
)

// letter is whether c may be in an axiom or a rule: A–Z, a–z and the
// turtle's + - [ ] |.
func letter(c rune) bool {
	return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || c == '+' || c == '-' || c == '[' || c == ']' || c == '|'
}

// word is whether v is low–MaxSymbols letters whose brackets close in order.
func word(v any, low int) bool {
	s, ok := v.(string)
	if !ok || len(s) < low || len(s) > MaxSymbols {
		return false
	}
	depth := 0
	for _, c := range s {
		if !letter(c) {
			return false
		}
		switch c {
		case '[':
			depth++
		case ']':
			depth--
		}
		if depth < 0 {
			return false
		}
	}
	return depth == 0
}

// lsystemGrowth is the longest string an L-system grows to at any depth up to
// depth, and the most steps it draws (F and G), counted with each letter's
// rule, saturating at saturated.
func lsystemGrowth(axiom string, rules map[string]string, depth int) (float64, float64) {
	set := map[rune]bool{}
	for _, c := range axiom {
		set[c] = true
	}
	for k, body := range rules {
		for _, c := range k + body {
			set[c] = true
		}
	}
	letters := make([]rune, 0, len(set))
	for c := range set {
		letters = append(letters, c)
	}
	sort.Slice(letters, func(i, j int) bool { return letters[i] < letters[j] })
	at := map[rune]int{}
	for i, c := range letters {
		at[c] = i
	}
	bodies := make([][]int, len(letters))
	for i, c := range letters {
		body, ok := rules[string(c)]
		if !ok {
			body = string(c)
		}
		for _, b := range body {
			bodies[i] = append(bodies[i], at[b])
		}
	}
	count := make([]float64, len(letters))
	for _, c := range axiom {
		count[at[c]]++
	}
	drawn := func() float64 {
		n := 0.0
		for _, c := range "FG" {
			if i, ok := at[c]; ok {
				n += count[i]
			}
		}
		return math.Min(n, saturated)
	}
	longest, most := float64(len(axiom)), drawn()
	for range depth {
		grown := make([]float64, len(letters))
		for i, n := range count {
			if n == 0 {
				continue
			}
			for _, j := range bodies[i] {
				grown[j] = math.Min(grown[j]+n, saturated)
			}
		}
		count = grown
		total := 0.0
		for _, n := range count {
			total += n
		}
		longest = math.Max(longest, math.Min(total, saturated))
		most = math.Max(most, drawn())
	}
	return longest, most
}

// stringRules is a checked L-system's rules as strings.
func stringRules(v any) map[string]string {
	rules := map[string]string{}
	for k, body := range v.(map[string]any) {
		rules[k] = body.(string)
	}
	return rules
}

// checkDesign refuses an L-system or IFS that breaks addendum 3; tree checks
// a field's tree over names.
func checkDesign(o map[string]any, sliders []string, tree func(string, []string) error) error {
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
	if o["kind"] == "ifs" {
		maps, ok := o["maps"].([]any)
		if !ok || len(maps) < 1 || len(maps) > MaxMaps {
			return fmt.Errorf("has maps that are not 1–%d", MaxMaps)
		}
		for _, m := range maps {
			if err := treesOf(m, 6, "a map", sliders); err != nil {
				return err
			}
		}
		if err := treesOf(o["weights"], len(maps), "weights", sliders); err != nil {
			return err
		}
		if !isInteger(o["points"], 1, MaxIFSPoints) {
			return fmt.Errorf("has points outside 1–%d", MaxIFSPoints)
		}
		if !isInteger(o["skip"], 0, MaxIFSSkip) {
			return fmt.Errorf("has a skip outside 0–%d", MaxIFSSkip)
		}
		if !isInteger(o["seed"], 0, maxPart) {
			return fmt.Errorf("has a seed that is not a whole number below 2^32")
		}
		return nil
	}
	if !word(o["axiom"], 1) {
		return fmt.Errorf("has an axiom that is not 1–%d letters with its brackets closed", MaxSymbols)
	}
	raw, ok := o["rules"].(map[string]any)
	if !ok || len(raw) > MaxRules {
		return fmt.Errorf("has rules that are not up to %d letters' rules", MaxRules)
	}
	for k, body := range raw {
		if len(k) != 1 || !letter(rune(k[0])) || k == "+" || k == "-" || k == "[" || k == "]" || k == "|" {
			return fmt.Errorf("has a rule for %q, not one letter", k)
		}
		if !word(body, 0) {
			return fmt.Errorf("has a rule for %s that is not up to %d letters with its brackets closed", k, MaxSymbols)
		}
	}
	if !isInteger(o["max_depth"], 0, MaxDepthDrawn) {
		return fmt.Errorf("has a max_depth outside 0–%d", MaxDepthDrawn)
	}
	longest, steps := lsystemGrowth(o["axiom"].(string), stringRules(raw), int(o["max_depth"].(float64)))
	if longest > MaxLSystemLength || steps > MaxLSystemSteps {
		return fmt.Errorf("grows past %d letters or %d steps by its max_depth", MaxLSystemLength, MaxLSystemSteps)
	}
	if err := tree("depth", sliders); err != nil {
		return err
	}
	own := append([]string{"d"}, sliders...)
	for _, field := range []string{"angle", "step", "heading"} {
		if err := tree(field, own); err != nil {
			return err
		}
	}
	if err := treesOf(o["start"], 2, "a start", own); err != nil {
		return err
	}
	for _, s := range sliders {
		if s == "d" {
			return fmt.Errorf("has a slider named d, its own variable")
		}
	}
	return nil
}
