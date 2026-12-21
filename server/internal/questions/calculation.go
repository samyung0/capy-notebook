package questions

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"hash/fnv"
	"maps"
	"math"
	"math/big"
	"reflect"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"

	"github.com/samyung0/capy-notebook/server/internal/fieldlimits"
)

// Stored on the private part key. Lists are expanded by the editor, never by
// a user-supplied range loop. Expressions are postfix with named operands.
type calculation struct {
	Prompt    string
	Solution  string
	Variables []calculationVariable
	Answers   [][]string
	Correct   int
	Tolerance float64
	Percent   bool
}

type calculationVariable struct {
	Name   string
	Values []float64
	Expr   []string
}

func (c *calculation) UnmarshalJSON(raw []byte) error {
	return exactKeys(raw, map[string]any{
		"prompt": &c.Prompt, "solution": &c.Solution, "variables": &c.Variables, "answers": &c.Answers,
		"correct": &c.Correct, "tolerance": &c.Tolerance, "percent": &c.Percent,
	})
}

func (v *calculationVariable) UnmarshalJSON(raw []byte) error {
	return exactKeys(raw, map[string]any{"name": &v.Name, "values": &v.Values, "expr": &v.Expr})
}

// exactKeys decodes a template object's keys with their exact letter case, as
// the editor and Rust read them: encoding/json would match "Answers" to
// answers, which they leave alone (Epo 2026-12-21). Other keys are ignored,
// and a repeated key's last value counts, as in the editor's JSON.parse.
func exactKeys(raw []byte, fields map[string]any) error {
	var keys map[string]json.RawMessage
	if err := json.Unmarshal(raw, &keys); err != nil {
		return err
	}
	for key, value := range keys {
		if field, ok := fields[key]; ok {
			if err := json.Unmarshal(value, field); err != nil {
				return err
			}
		}
	}
	return nil
}

// expressionTokens is the most an expression holds, as the editor's compile
// stops at (Epo 2026-12-21: a crafted quiz cost seconds per read).
const expressionTokens = 100

var variableName = regexp.MustCompile(`^[a-zA-Z][a-zA-Z0-9_]{0,23}$`)
var variableSlot = regexp.MustCompile(`\{[a-zA-Z][a-zA-Z0-9_]{0,23}\}`)
var literal = regexp.MustCompile(`^-?([0-9]+(\.[0-9]+)?|\.[0-9]+)$`)

// step is one postfix token compiled once: an operator (op), else a literal
// (x, v -1) or a variable's index (v), so sampling a pool parses nothing.
type step struct {
	op byte
	x  float64
	v  int
}

var operators = map[string]byte{"neg": 'n', "abs": 'a', "sqrt": 's', "round": 'r', "+": '+', "-": '-', "*": '*', "/": '/', "^": '^'}

// compile checks an expression's tokens, names and stack once; names holds
// the variables it may read, by index.
func compile(tokens []string, names map[string]int) ([]step, bool) {
	if len(tokens) == 0 || len(tokens) > expressionTokens {
		return nil, false
	}
	out := make([]step, len(tokens))
	depth := 0
	for i, t := range tokens {
		if op, ok := operators[t]; ok {
			binary := strings.ContainsRune("+-*/^", rune(op))
			if depth < 1 || binary && depth < 2 {
				return nil, false
			}
			if binary {
				depth--
			}
			out[i] = step{op: op}
			continue
		}
		if v, ok := names[t]; ok {
			out[i] = step{v: v}
		} else if literal.MatchString(t) {
			x, _ := strconv.ParseFloat(t, 64)
			out[i] = step{x: x, v: -1}
		} else {
			return nil, false
		}
		depth++
	}
	return out, depth == 1
}

// evaluate runs a compiled expression; NaN when a step leaves the finite
// numbers.
func evaluate(program []step, env []float64, stack []float64) float64 {
	stack = stack[:0]
	for _, s := range program {
		n := len(stack)
		switch s.op {
		case 0:
			x := s.x
			if s.v >= 0 {
				x = env[s.v]
			}
			stack = append(stack, x)
		case 'n':
			stack[n-1] = -stack[n-1]
		case 'a':
			stack[n-1] = math.Abs(stack[n-1])
		case 's':
			stack[n-1] = math.Sqrt(stack[n-1])
		case 'r':
			stack[n-1] = math.Round(stack[n-1])
		default:
			a, b := stack[n-2], stack[n-1]
			switch s.op {
			case '+':
				a += b
			case '-':
				a -= b
			case '*':
				a *= b
			case '/':
				a /= b
			case '^':
				a = math.Pow(a, b)
			}
			stack = stack[:n-1]
			stack[n-2] = a
		}
		if !(math.Abs(stack[len(stack)-1]) <= math.MaxFloat64) {
			return math.NaN()
		}
	}
	return stack[0]
}

// formatted prints x to at most nine decimals as the editor's toFixed(9)
// does, an exact tie away from zero. Only an odd multiple of 1/1024 ties at
// the ninth decimal, which FormatFloat would round to even.
func formatted(x float64) string {
	if x == math.Trunc(x) {
		// Values and results stay within 1e12, where integers are exact.
		return strconv.FormatInt(int64(x), 10)
	}
	s := strconv.FormatFloat(x, 'f', 9, 64)
	if t := x * 1024; t == math.Trunc(t) && t/2 != math.Trunc(t/2) {
		// x·10⁹ = t·1953125/2: round its half up.
		n := new(big.Int).Mul(big.NewInt(int64(math.Abs(t))), big.NewInt(1953125))
		digits := n.Add(n, big.NewInt(1)).Rsh(n, 1).String()
		digits = strings.Repeat("0", max(0, 10-len(digits))) + digits
		s = digits[:len(digits)-9] + "." + digits[len(digits)-9:]
		if x < 0 {
			s = "-" + s
		}
	}
	s = strings.TrimRight(strings.TrimRight(s, "0"), ".")
	if s == "-0" {
		return "0"
	}
	return s
}

// slots is a text cut at its {name} slots once, so filling a sample joins.
type slots struct {
	texts []string
	vars  []int
}

func cut(s string, names map[string]int) slots {
	var out slots
	last := 0
	for _, m := range variableSlot.FindAllStringIndex(s, -1) {
		if v, ok := names[s[m[0]+1:m[1]-1]]; ok {
			out.texts = append(out.texts, s[last:m[0]])
			out.vars = append(out.vars, v)
			last = m[1]
		}
	}
	out.texts = append(out.texts, s[last:])
	return out
}

func (t slots) fill(values []string) string {
	var b strings.Builder
	for i, text := range t.texts {
		b.WriteString(text)
		if i < len(t.vars) {
			b.WriteString(values[t.vars[i]])
		}
	}
	return b.String()
}

// parsed is a template compiled once: its expressions, its texts cut at their
// slots and the samples that make an example (valid).
type parsed struct {
	spec             calculation
	vars             [][]step
	answers          [][]step
	prompt, solution slots
	valid            []int
}

type example struct {
	prompt, solution string
	options          []any
}

func (c *parsed) sample(index int, env, stack []float64, shown []string) (example, bool) {
	for i, v := range c.spec.Variables {
		var x float64
		if n := len(v.Values); n > 0 {
			x = v.Values[index%n]
			index /= n
		} else {
			x = evaluate(c.vars[i], env, stack)
		}
		if !(math.Abs(x) <= 1e12) {
			return example{}, false
		}
		env[i] = x
	}
	opts := make([]any, 0, len(c.answers))
	for _, expr := range c.answers {
		x := evaluate(expr, env, stack)
		if !(math.Abs(x) <= 1e12) {
			return example{}, false
		}
		s := formatted(x)
		if slices.Contains(opts, any(s)) {
			return example{}, false
		}
		opts = append(opts, s)
	}
	for i := range c.spec.Variables {
		shown[i] = formatted(env[i])
	}
	return example{c.prompt.fill(shown), c.solution.fill(shown), opts}, true
}

// example is the sample at index, which parseCalculation found valid.
func (c *parsed) example(index int) example {
	n := len(c.spec.Variables)
	row, _ := c.sample(index, make([]float64, n), make([]float64, 0, expressionTokens), make([]string, n))
	return row
}

// calculationCacheSize bounds calculations: a template is at most 4096
// bytes and its parse some tens of KB at the caps, so a few MB in all.
const calculationCacheSize = 256

// calculations holds recently parsed templates by their text, so a read parses
// each template once (Epo 2026-12-21, "each read parses it once"): validation
// parses it, and the read's resolve and learner view take the same parse. A
// parse is never written after parseCalculation, so reads share it.
var calculations = struct {
	sync.Mutex
	parsed map[string]*parsed
}{parsed: map[string]*parsed{}}

// calculationOf is parseCalculation through calculations; a refused
// template is not kept.
func calculationOf(raw string) (*parsed, error) {
	calculations.Lock()
	c, ok := calculations.parsed[raw]
	calculations.Unlock()
	if ok {
		return c, nil
	}
	c, err := parseCalculation(raw)
	if err != nil {
		return nil, err
	}
	calculations.Lock()
	defer calculations.Unlock()
	if len(calculations.parsed) >= calculationCacheSize {
		for key := range calculations.parsed {
			delete(calculations.parsed, key)
			break
		}
	}
	calculations.parsed[raw] = c
	return c, nil
}

func parseCalculation(raw string) (*parsed, error) {
	c := &parsed{}
	spec := &c.spec
	invalid := fail("invalid calculation")
	if len(raw) > 4096 || json.Unmarshal([]byte(raw), spec) != nil || len(spec.Variables) > 12 || spec.Correct < 0 || spec.Correct >= len(spec.Answers) || len(spec.Answers) < 1 || len(spec.Answers) > 6 || spec.Tolerance < 0 || spec.Tolerance > 1e12 || strings.TrimSpace(spec.Prompt) == "" {
		return nil, invalid
	}
	total := 1
	names := map[string]int{}
	c.vars = make([][]step, len(spec.Variables))
	for i, v := range spec.Variables {
		// The evaluator's operators are no variable's name (TS compile).
		_, isOperator := operators[v.Name]
		_, seen := names[v.Name]
		if !variableName.MatchString(v.Name) || isOperator || seen || (len(v.Values) == 0) == (len(v.Expr) == 0) {
			return nil, invalid
		}
		if len(v.Values) > 0 {
			total *= len(v.Values)
			if total > 256 {
				return nil, invalid
			}
			unique := map[float64]bool{}
			for _, n := range v.Values {
				if math.Abs(n) > 1e9 || unique[n] {
					return nil, invalid
				}
				unique[n] = true
			}
		} else if expr, ok := compile(v.Expr, names); ok {
			c.vars[i] = expr
		} else {
			return nil, invalid
		}
		names[v.Name] = i
	}
	for _, tokens := range spec.Answers {
		expr, ok := compile(tokens, names)
		if !ok {
			return nil, invalid
		}
		c.answers = append(c.answers, expr)
	}
	c.prompt, c.solution = cut(spec.Prompt, names), cut(spec.Solution, names)
	n := len(spec.Variables)
	env, stack, shown := make([]float64, n), make([]float64, 0, expressionTokens), make([]string, n)
	prompts := map[string]bool{}
	for i := range total {
		if row, ok := c.sample(i, env, stack, shown); ok {
			if prompts[row.prompt] || len([]rune(row.prompt)) > fieldlimits.QuestionText || len([]rune(row.solution)) > fieldlimits.QuestionText {
				return nil, invalid
			}
			prompts[row.prompt] = true
			c.valid = append(c.valid, i)
		}
	}
	if len(c.valid) < 2 {
		return nil, invalid
	}
	return c, nil
}

// CalculationID keeps all numeric variants in one review history without
// recording the private variable definitions on learner attempts. It hashes
// what the template asks, its prompt and variables, so editing its answers,
// tolerance or explanation keeps review progress (Epo 2026-12-21), as other
// questions' keys and solutions do.
func CalculationID(part map[string]any) string {
	if raw, ok := part["calculation"].(string); ok {
		var asks struct {
			Prompt    string          `json:"prompt"`
			Variables json.RawMessage `json:"variables"`
		}
		_ = json.Unmarshal([]byte(raw), &asks)
		key, _ := json.Marshal(asks)
		return fmt.Sprintf("%x", sha256.Sum256(key))
	}
	id, _ := part["calculationId"].(string)
	return id
}

// resolvedPart is part showing the example its seed and version pick, with
// calculationId in place of its template; part itself is not written. The same
// attempt seed selects the same valid combination for display, reveal and
// grading; no seed picks the first.
func resolvedPart(part map[string]any, raw, seed string, version uint32) (map[string]any, error) {
	c, err := calculationOf(raw)
	if err != nil {
		return nil, err
	}
	k := 0
	if seed != "" {
		h := fnv.New32a()
		_, _ = h.Write([]byte(seed + "/" + fmt.Sprint(part["id"])))
		k = int((uint64(h.Sum32()) + uint64(version)) % uint64(len(c.valid)))
	}
	row := c.example(c.valid[k])
	out := maps.Clone(part)
	delete(out, "calculation")
	out["calculationId"] = CalculationID(part)
	out["blocks"] = []any{map[string]any{"type": "text", "text": row.prompt}}
	out["solution"] = []any{}
	if strings.TrimSpace(row.solution) != "" {
		out["solution"] = []any{map[string]any{"type": "text", "text": row.solution}}
	}
	if len(row.options) == 1 {
		tol := c.spec.Tolerance
		if c.spec.Percent {
			// In the editor's order, so both give the same float.
			x, _ := strconv.ParseFloat(row.options[0].(string), 64)
			tol = math.Abs(x) * c.spec.Tolerance / 100
		}
		out["answer"] = map[string]any{"type": "short", "accepted": row.options, "tolerance": tol}
	} else {
		out["answer"] = map[string]any{"type": "mcq", "correct": []any{float64(c.spec.Correct)}, "options": row.options, "shuffle": true}
	}
	return out, nil
}

// ResolveCalculations puts in qs, for each question with a calculated part, a
// copy showing its example (resolvedPart). The maps passed in are never
// written, so a question from a shared cache stays as stored.
func ResolveCalculations(qs []map[string]any, seed string, version uint32) error {
	for i, q := range qs {
		parts, _ := q["parts"].([]any)
		var copied []any
		for j, p := range parts {
			part, _ := p.(map[string]any)
			raw, ok := part["calculation"].(string)
			if !ok {
				continue
			}
			resolved, err := resolvedPart(part, raw, seed, version)
			if err != nil {
				return err
			}
			if copied == nil {
				copied = slices.Clone(parts)
			}
			copied[j] = resolved
		}
		if copied != nil {
			out := maps.Clone(q)
			out["parts"] = copied
			qs[i] = out
		}
	}
	return nil
}

// ResolveCalculation is ResolveCalculations for one question: q itself, or
// its resolved copy.
func ResolveCalculation(q map[string]any, seed string, version uint32) (map[string]any, error) {
	qs := []map[string]any{q}
	err := ResolveCalculations(qs, seed, version)
	return qs[0], err
}

// CheckCalculatedParts refuses a question whose calculated part holds other
// text or explanation than its template's first example: every read rebuilds
// them from the template, so a figure, film or text an agent put there would
// never show (Epo 2026-12-21). The agent write paths check it.
func CheckCalculatedParts(q map[string]any) error {
	parts, _ := q["parts"].([]any)
	for _, raw := range parts {
		p, _ := raw.(map[string]any)
		template, ok := p["calculation"].(string)
		if !ok {
			continue
		}
		first, err := resolvedPart(p, template, "", 0)
		if err != nil {
			return inPart(p, fail("invalid calculated question"))
		}
		if !reflect.DeepEqual(p["blocks"], first["blocks"]) || !reflect.DeepEqual(p["solution"], first["solution"]) {
			return inPart(p, fail("a calculated part's text and explanation come from its calculation; put figures, films and other content in the question's opening text (stem)"))
		}
	}
	return nil
}
