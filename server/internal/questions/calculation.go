package questions

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"github.com/samyung0/capy-notebook/server/internal/fieldlimits"
	"hash/fnv"
	"math"
	"regexp"
	"strconv"
	"strings"
)

// Stored on the private part key. Lists are expanded by the editor, never by
// a user-supplied range loop. Expressions are postfix with named operands.
type calculation struct {
	Prompt    string
	Solution  string
	Variables []struct {
		Name   string
		Values []float64
		Expr   []string
	}
	Answers   [][]string
	Correct   int
	Tolerance float64
	Percent   bool
}

var variableName = regexp.MustCompile(`^[a-zA-Z][a-zA-Z0-9_]{0,23}$`)
var variableSlot = regexp.MustCompile(`\{[a-zA-Z][a-zA-Z0-9_]{0,23}\}`)
var literal = regexp.MustCompile(`^-?([0-9]+(\.[0-9]+)?|\.[0-9]+)$`)

func evaluate(tokens []string, env map[string]float64) float64 {
	stack := make([]float64, 0, len(tokens))
	for _, t := range tokens {
		n := len(stack)
		switch t {
		case "neg", "abs", "sqrt", "round":
			if n < 1 {
				return math.NaN()
			}
			x := stack[n-1]
			switch t {
			case "neg":
				x = -x
			case "abs":
				x = math.Abs(x)
			case "sqrt":
				x = math.Sqrt(x)
			case "round":
				x = math.Round(x)
			}
			stack[n-1] = x
		case "+", "-", "*", "/", "^":
			if n < 2 {
				return math.NaN()
			}
			a, b := stack[n-2], stack[n-1]
			switch t {
			case "+":
				a += b
			case "-":
				a -= b
			case "*":
				a *= b
			case "/":
				a /= b
			case "^":
				a = math.Pow(a, b)
			}
			stack = stack[:n-1]
			stack[n-2] = a
		default:
			x, ok := env[t]
			if !ok {
				if !literal.MatchString(t) {
					return math.NaN()
				}
				x, _ = strconv.ParseFloat(t, 64)
			}
			stack = append(stack, x)
		}
		if !(math.Abs(stack[len(stack)-1]) <= math.MaxFloat64) {
			return math.NaN()
		}
	}
	if len(stack) != 1 {
		return math.NaN()
	}
	return stack[0]
}

func formatted(x float64) string {
	s := strings.TrimRight(strings.TrimRight(strconv.FormatFloat(x, 'f', 9, 64), "0"), ".")
	if s == "-0" {
		return "0"
	}
	return s
}

type example struct {
	prompt, solution string
	options          []any
}

func (spec calculation) sample(index int) (example, bool) {
	env := map[string]float64{}
	for _, v := range spec.Variables {
		var x float64
		if n := len(v.Values); n > 0 {
			x = v.Values[index%n]
			index /= n
		} else {
			x = evaluate(v.Expr, env)
		}
		if !(math.Abs(x) <= 1e12) {
			return example{}, false
		}
		env[v.Name] = x
	}
	opts := []any{}
	seen := map[string]bool{}
	for _, expr := range spec.Answers {
		x := evaluate(expr, env)
		if !(math.Abs(x) <= 1e12) {
			return example{}, false
		}
		s := formatted(x)
		if seen[s] {
			return example{}, false
		}
		seen[s] = true
		opts = append(opts, s)
	}
	fill := func(s string) string {
		return variableSlot.ReplaceAllStringFunc(s, func(m string) string {
			if x, ok := env[m[1:len(m)-1]]; ok {
				return formatted(x)
			}
			return m
		})
	}
	return example{fill(spec.Prompt), fill(spec.Solution), opts}, true
}

func parseCalculation(raw string) (calculation, []int, error) {
	var spec calculation
	invalid := fail("invalid calculation")
	if len(raw) > 4096 || json.Unmarshal([]byte(raw), &spec) != nil || len(spec.Variables) > 12 || spec.Correct < 0 || spec.Correct >= len(spec.Answers) || len(spec.Answers) < 1 || len(spec.Answers) > 6 || spec.Tolerance < 0 || spec.Tolerance > 1e12 || strings.TrimSpace(spec.Prompt) == "" {
		return spec, nil, invalid
	}
	total := 1
	seen := map[string]bool{}
	for _, v := range spec.Variables {
		if !variableName.MatchString(v.Name) || seen[v.Name] || (len(v.Values) == 0) == (len(v.Expr) == 0) {
			return spec, nil, invalid
		}
		seen[v.Name] = true
		if len(v.Values) > 0 {
			total *= len(v.Values)
			if total > 256 {
				return spec, nil, invalid
			}
			unique := map[float64]bool{}
			for _, n := range v.Values {
				if math.Abs(n) > 1e9 || unique[n] {
					return spec, nil, invalid
				}
				unique[n] = true
			}
		}
	}
	var valid []int
	prompts := map[string]bool{}
	for i := range total {
		if row, ok := spec.sample(i); ok {
			if prompts[row.prompt] || len([]rune(row.prompt)) > fieldlimits.QuestionText || len([]rune(row.solution)) > fieldlimits.QuestionText {
				return spec, nil, invalid
			}
			prompts[row.prompt] = true
			valid = append(valid, i)
		}
	}
	if len(valid) < 2 {
		return spec, nil, invalid
	}
	return spec, valid, nil
}

// CalculationID keeps all numeric variants in one review history without
// recording the private variable definitions on learner attempts.
func CalculationID(part map[string]any) string {
	if raw, ok := part["calculation"].(string); ok {
		return fmt.Sprintf("%x", sha256.Sum256([]byte(raw)))
	}
	id, _ := part["calculationId"].(string)
	return id
}

// ResolveCalculations acts on a freshly decoded copy. The same attempt seed
// selects the same valid combination for display, reveal and grading.
func ResolveCalculations(qs []map[string]any, seed string, version uint32) error {
	for _, q := range qs {
		parts, _ := q["parts"].([]any)
		for _, p := range parts {
			part, _ := p.(map[string]any)
			raw, ok := part["calculation"].(string)
			if !ok {
				continue
			}
			spec, valid, err := parseCalculation(raw)
			if err != nil {
				return err
			}
			h := fnv.New32a()
			_, _ = h.Write([]byte(seed + "/" + fmt.Sprint(part["id"])))
			k := 0
			if seed != "" {
				k = int((uint64(h.Sum32()) + uint64(version)) % uint64(len(valid)))
			}
			row, _ := spec.sample(valid[k])
			part["calculationId"] = CalculationID(part)
			delete(part, "calculation")
			part["blocks"] = []any{map[string]any{"type": "text", "text": row.prompt}}
			part["solution"] = []any{}
			if strings.TrimSpace(row.solution) != "" {
				part["solution"] = []any{map[string]any{"type": "text", "text": row.solution}}
			}
			if len(row.options) == 1 {
				tol := spec.Tolerance
				if spec.Percent {
					x, _ := strconv.ParseFloat(row.options[0].(string), 64)
					tol *= math.Abs(x) / 100
				}
				part["answer"] = map[string]any{"type": "short", "accepted": row.options, "tolerance": tol}
			} else {
				part["answer"] = map[string]any{"type": "mcq", "correct": []any{float64(spec.Correct)}, "options": row.options, "shuffle": true}

			}
		}
	}
	return nil
}
