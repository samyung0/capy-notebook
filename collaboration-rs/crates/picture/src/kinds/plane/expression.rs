//! A plane's formula rows read as the browser reads them
//! (`questions/graphSyntax.ts` `readExpression`, with the functions of
//! `graph/calls.ts`): the LaTeX a row's math field writes, or plain text,
//! is a function of x (`y=…`, `f(x)=…` or a bare expression in x) or an
//! implicit curve (any other equation in x and y), with an optional
//! restriction on x. A row is refused exactly where the browser's reader
//! throws, by the same message key ([RowError]); the drawing then draws
//! nothing for it, as `markExpression` does.
//!
//! Evaluation keeps JavaScript's numbers: f64, the same operations in the
//! same order, and `**`, `Math.max` and `Math.min` as ECMAScript defines
//! them where Rust's differ. The transcendental functions are the
//! platform's, which may differ from V8's in the last bit (the parity
//! corpus, `fixtures/rows`, holds them to a tolerance).

use super::number::precision;

/// Why a row doesn't read: the browser's `RowError`, named by its message
/// key (`question_ui_graph_row_*`).
#[derive(Clone, Debug, PartialEq)]
pub enum RowError {
    /// Still being typed (`UnfinishedRow`), which says nothing.
    Unfinished,
    Unreadable,
    NotYet,
    NeedsNumber,
    Undefined(String),
    Domain,
    /// `question_ui_enter_a_valid_function_domain`: the ends out of order.
    DomainOrder,
    NameTooLong,
    Circle,
    /// `question_ui_select_a_center_and_a_positive_radius`.
    Radius,
    Points(&'static str),
    /// Nested past [DEPTH_MAX]: where the browser's reader runs out of stack
    /// (a `RangeError`, which `markExpression` catches too).
    TooDeep,
}

/// How deep the reader nests (each `atom` and each `power`) before giving
/// up. A row within the row cap (1,000 characters) nests at most about
/// 1,000 deep; V8 reads 2,000 brackets deep and runs out of stack before
/// 4,000.
const DEPTH_MAX: usize = 2_000;
/// `limits.QUESTION_GRAPH_NAME_MAX`.
const NAME_MAX: usize = 20;

/// The functions a row may call (`CALLS`).
const FUNCTIONS: [&str; 23] = [
    "abs", "acos", "asin", "atan", "ceil", "cos", "cosh", "cot", "csc", "exp", "floor", "ln",
    "log", "max", "min", "pow", "root", "sec", "sin", "sinh", "sqrt", "tan", "tanh",
];
/// The commands and how many points each takes, 0 for three or more.
const COMMANDS: [(&str, usize); 7] = [
    ("angle", 3),
    ("arc", 3),
    ("circle", 2),
    ("line", 2),
    ("polygon", 0),
    ("sector", 3),
    ("segment", 2),
];
/// `WORDS`: the functions and commands, longest first, so `asin` wins over
/// `sin` when a name is split.
const WORDS: [&str; 30] = [
    "polygon", "segment", "circle", "sector", "angle", "floor", "acos", "asin", "atan", "ceil",
    "cosh", "line", "root", "sinh", "sqrt", "tanh", "abs", "arc", "cos", "cot", "csc", "exp",
    "log", "max", "min", "pow", "sec", "sin", "tan", "ln",
];
/// Spacing and sizing commands, which read as nothing.
const SILENT: [&str; 20] = [
    " ",
    "!",
    ",",
    ":",
    ";",
    "Big",
    "Bigg",
    "Biggl",
    "Biggr",
    "Bigl",
    "Bigr",
    "big",
    "bigg",
    "biggl",
    "biggr",
    "bigl",
    "bigr",
    "displaystyle",
    "qquad",
    "quad",
];
/// Commands whose argument reads as written: `\operatorname{floor}`.
const UPRIGHT: [&str; 4] = ["mathit", "mathrm", "operatorname", "text"];
/// `SYMBOLS` is a plain object, so `\toString` and the other names
/// `Object.prototype` holds find a function there: a token that is no
/// number, name or operator.
const INHERITED: [&str; 7] = [
    "constructor",
    "hasOwnProperty",
    "isPrototypeOf",
    "propertyIsEnumerable",
    "toLocaleString",
    "toString",
    "valueOf",
];

fn function(name: &str) -> bool {
    FUNCTIONS.contains(&name)
}

fn command_points(name: &str) -> Option<(&'static str, usize)> {
    COMMANDS.iter().find(|(own, _)| *own == name).copied()
}

/// `\sin^{-1}x` is arcsin x, as Desmos reads it.
fn inverse(name: &str) -> Option<&'static str> {
    match name {
        "cos" => Some("acos"),
        "sin" => Some("asin"),
        "tan" => Some("atan"),
        _ => None,
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Class {
    Num,
    Name,
    Op,
    /// A function found in `SYMBOLS`' prototype: its `v` reads as nothing.
    Other,
}

#[derive(Clone, Debug)]
struct Token {
    class: Class,
    v: String,
}

fn op(v: &str) -> Token {
    Token {
        class: Class::Op,
        v: v.to_owned(),
    }
}

fn named(v: &str) -> Token {
    Token {
        class: Class::Name,
        v: v.to_owned(),
    }
}

fn num(v: &str) -> Token {
    Token {
        class: Class::Num,
        v: v.to_owned(),
    }
}

fn paren(tokens: Vec<Token>) -> Vec<Token> {
    let mut out = Vec::with_capacity(tokens.len() + 2);
    out.push(op("("));
    out.extend(tokens);
    out.push(op(")"));
    out
}

/// The commands MathLive writes that read as one token (`SYMBOLS`).
fn symbol(name: &str) -> Option<Token> {
    Some(match name {
        "{" | "lbrace" => op("{"),
        "}" | "rbrace" => op("}"),
        "arccos" => named("acos"),
        "arcsin" => named("asin"),
        "arctan" => named("atan"),
        "ast" | "cdot" | "times" => op("*"),
        "div" => op("/"),
        "exponentialE" => named("e"),
        "ge" | "geq" | "geqslant" => op(">="),
        "gt" => op(">"),
        "lbrack" | "lparen" => op("("),
        "le" | "leq" | "leqslant" => op("<="),
        "lt" => op("<"),
        "lvert" | "mid" | "rvert" | "vert" => op("|"),
        "pi" => named("pi"),
        "rbrack" | "rparen" => op(")"),
        _ if INHERITED.contains(&name) => Token {
            class: Class::Other,
            v: String::new(),
        },
        _ => return None,
    })
}

fn letter(c: u16) -> bool {
    matches!(c, 0x41..=0x5A | 0x61..=0x7A)
}

fn digit(c: u16) -> bool {
    matches!(c, 0x30..=0x39)
}

fn is(c: Option<u16>, ascii: u8) -> bool {
    c == Some(u16::from(ascii))
}

/// JavaScript's `\s`.
fn space(c: u16) -> bool {
    char::from_u32(u32::from(c)).is_some_and(super::elements::js_space)
}

/// `/^\w+$/`.
fn word(text: &str) -> bool {
    !text.is_empty() && text.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

/// `POINT_NAME`, `/^[A-Za-z](?:_[A-Za-z0-9]+)?$/`.
fn point_name(text: &str) -> bool {
    let bytes = text.as_bytes();
    match bytes {
        [first] => first.is_ascii_alphabetic(),
        [first, b'_', rest @ ..] => {
            first.is_ascii_alphabetic()
                && !rest.is_empty()
                && rest.iter().all(u8::is_ascii_alphanumeric)
        }
        _ => false,
    }
}

/// `FUNCTION_OF_X`, `/^[A-Za-z] \( x \)$/`.
fn function_of_x_name(text: &str) -> bool {
    matches!(text.as_bytes(), [first, rest @ ..] if first.is_ascii_alphabetic() && rest == b" ( x )")
}

/// `tokenize`'s reading position over the row's UTF-16 code units, as the
/// browser indexes the string.
struct Lexer {
    s: Vec<u16>,
    i: usize,
    depth: usize,
}

impl Lexer {
    fn at(&self) -> Option<u16> {
        self.s.get(self.i).copied()
    }

    fn space(&mut self) {
        while self.at().is_some_and(space) {
            self.i += 1;
        }
    }

    fn text(&self, from: usize) -> String {
        String::from_utf16_lossy(&self.s[from..self.i])
    }

    fn skip_digits(&mut self) -> usize {
        let from = self.i;
        while self.at().is_some_and(digit) {
            self.i += 1;
        }
        self.i - from
    }

    /// `NUMBER`, `/\d+(?:\.\d*)?|\.\d+/y`.
    fn number(&mut self) -> Result<String, RowError> {
        let from = self.i;
        if self.skip_digits() > 0 {
            if is(self.at(), b'.') {
                self.i += 1;
                self.skip_digits();
            }
        } else if is(self.at(), b'.') && self.s.get(self.i + 1).copied().is_some_and(digit) {
            self.i += 1;
            self.skip_digits();
        } else {
            return Err(RowError::Unreadable);
        }
        Ok(self.text(from))
    }

    /// `LETTERS`, `/[A-Za-z]+/y`.
    fn letters(&mut self) -> Result<String, RowError> {
        let from = self.i;
        while self.at().is_some_and(letter) {
            self.i += 1;
        }
        if self.i == from {
            return Err(RowError::Unreadable);
        }
        Ok(self.text(from))
    }

    /// `COMMAND_NAME`, `/[A-Za-z]+|[^A-Za-z]/y`.
    fn command_name(&mut self) -> Result<String, RowError> {
        match self.at() {
            Some(c) if letter(c) => self.letters(),
            Some(_) => {
                self.i += 1;
                Ok(self.text(self.i - 1))
            }
            None => Err(RowError::Unreadable),
        }
    }

    /// Tokens up to `close`, which is passed.
    fn until(&mut self, close: u8) -> Result<Vec<Token>, RowError> {
        let mut out = Vec::new();
        loop {
            self.space();
            match self.at() {
                None => return Err(RowError::Unfinished),
                Some(c) if c == u16::from(close) => {
                    self.i += 1;
                    return Ok(out);
                }
                Some(_) => out.extend(self.atom(false)?),
            }
        }
    }

    /// A command's argument: a braced group, or one letter, number or
    /// command.
    fn argument(&mut self) -> Result<Vec<Token>, RowError> {
        self.space();
        if is(self.at(), b'{') {
            self.i += 1;
            return self.until(b'}');
        }
        self.atom(true)
    }

    fn command(&mut self, name: &str) -> Result<Vec<Token>, RowError> {
        if name == "placeholder" {
            return Err(RowError::Unfinished);
        }
        if SILENT.contains(&name) {
            return Ok(Vec::new());
        }
        let opening = matches!(name, "left" | "mleft");
        if opening || matches!(name, "right" | "mright") {
            self.space();
            if is(self.at(), b'.') {
                self.i += 1;
                return Ok(Vec::new());
            }
            let delimiter = self.atom(true)?;
            // `\left| … \right|` is unambiguous, unlike a bare bar.
            if delimiter.first().map(|token| token.v.as_str()) != Some("|") {
                return Ok(delimiter);
            }
            return Ok(if opening {
                vec![named("abs"), op("(")]
            } else {
                vec![op(")")]
            });
        }
        if matches!(name, "frac" | "dfrac" | "tfrac") {
            let mut inner = paren(self.argument()?);
            inner.push(op("/"));
            inner.extend(paren(self.argument()?));
            return Ok(paren(inner));
        }
        if name == "sqrt" {
            self.space();
            if !is(self.at(), b'[') {
                let mut out = vec![named("sqrt")];
                out.extend(paren(self.argument()?));
                return Ok(out);
            }
            self.i += 1;
            let index = self.until(b']')?;
            let mut inner = self.argument()?;
            inner.push(op(","));
            inner.extend(index);
            let mut out = vec![named("root")];
            out.extend(paren(inner));
            return Ok(out);
        }
        if matches!(name, "lfloor" | "lceil") {
            return Ok(vec![named(&name[1..]), op("(")]);
        }
        if matches!(name, "rfloor" | "rceil") {
            return Ok(vec![op(")")]);
        }
        // `\log_{b}x` is ln x / ln b.
        if name == "log" && is(self.at(), b'_') {
            self.i += 1;
            let base = self.argument()?;
            let mut inner = vec![num("1"), op("/"), named("ln")];
            inner.extend(paren(base));
            let mut out = paren(inner);
            out.push(named("ln"));
            return Ok(out);
        }
        if UPRIGHT.contains(&name) {
            // `\operatorname*{…}` reads as `\operatorname{…}`.
            if is(self.at(), b'*') {
                self.i += 1;
            }
            return self.argument();
        }
        if let Some(token) = symbol(name) {
            return Ok(vec![token]);
        }
        if function(name) {
            return Ok(vec![named(name)]);
        }
        // `\theta`: a name, which the row then says is not defined.
        if name.bytes().next().is_some_and(|b| b.is_ascii_alphabetic()) {
            return Ok(vec![named(name)]);
        }
        Err(RowError::Unreadable)
    }

    /// The next token or tokens; `single` reads one letter, as a command's
    /// argument does.
    fn atom(&mut self, single: bool) -> Result<Vec<Token>, RowError> {
        self.depth += 1;
        if self.depth > DEPTH_MAX {
            return Err(RowError::TooDeep);
        }
        let read = self.atom_in(single);
        self.depth -= 1;
        read
    }

    fn atom_in(&mut self, single: bool) -> Result<Vec<Token>, RowError> {
        self.space();
        let Some(c) = self.at() else {
            return Err(RowError::Unfinished);
        };
        if digit(c) || c == u16::from(b'.') {
            if !(single && c != u16::from(b'.')) {
                return Ok(vec![num(&self.number()?)]);
            }
            self.i += 1;
            return Ok(vec![num(&self.text(self.i - 1))]);
        }
        if letter(c) {
            if single {
                self.i += 1;
                return Ok(vec![named(&self.text(self.i - 1))]);
            }
            let word = self.letters()?;
            if !is(self.at(), b'_') {
                return Ok(split_name(&word));
            }
            self.i += 1;
            let sub: String = self
                .argument()?
                .iter()
                .map(|token| token.v.as_str())
                .collect();
            if !self::word(&sub) {
                return Err(RowError::Unreadable);
            }
            return Ok(split_name(&format!("{word}_{sub}")));
        }
        self.i += 1;
        let Ok(ascii) = u8::try_from(c) else {
            return Err(RowError::Unreadable);
        };
        match ascii {
            b'\\' => {
                let name = self.command_name()?;
                self.command(&name)
            }
            b'^' => {
                self.space();
                // `x^(2)` as plain text writes it; else as LaTeX reads it,
                // `x^23` x²·3.
                if is(self.at(), b'(') {
                    return Ok(vec![op("^")]);
                }
                let mut out = vec![op("^")];
                out.extend(paren(self.argument()?));
                Ok(out)
            }
            b'[' => Ok(vec![op("(")]),
            b']' => Ok(vec![op(")")]),
            b'<' | b'>' => {
                let sign = if ascii == b'<' { "<" } else { ">" };
                if !is(self.at(), b'=') {
                    return Ok(vec![op(sign)]);
                }
                self.i += 1;
                Ok(vec![op(&format!("{sign}="))])
            }
            b'+' | b'-' | b'*' | b'/' | b'(' | b')' | b',' | b'|' | b'=' | b'{' | b'}' => {
                Ok(vec![op(&self.text(self.i - 1))])
            }
            _ => Err(RowError::Unreadable),
        }
    }
}

/// Tokens of a row's LaTeX (`tokenize`): the subset MathLive writes and the
/// plain text it reads the same as. A bare `{…}` is a restriction's braces.
fn tokenize(source: &str) -> Result<Vec<Token>, RowError> {
    let mut text = String::with_capacity(source.len());
    for c in source.chars() {
        match c {
            '≤' | '⩽' => text.push_str("\\le "),
            '≥' | '⩾' => text.push_str("\\ge "),
            '−' | '–' => text.push('-'),
            '·' | '×' | '⋅' => text.push('*'),
            'π' => text.push_str("\\pi "),
            c => text.push(c),
        }
    }
    let mut lexer = Lexer {
        s: text.encode_utf16().collect(),
        i: 0,
        depth: 0,
    };
    let mut tokens = Vec::new();
    lexer.space();
    while lexer.i < lexer.s.len() {
        tokens.extend(lexer.atom(false)?);
        lexer.space();
    }
    Ok(tokens)
}

/// `splitName`: `sinx` → sin x, `xy` → x y, `A_1` stays one name.
fn split_name(name: &str) -> Vec<Token> {
    let mut out = Vec::new();
    split_into(name, &mut out);
    out
}

fn split_into(name: &str, out: &mut Vec<Token>) {
    // Names are ASCII here: letters, then `_` and a word.
    if let Some((base, rest)) = name.split_once('_') {
        let sub = rest.split('_').next().unwrap_or_default();
        let (before, last) = base.split_at(base.len().saturating_sub(1));
        split_into(before, out);
        out.push(named(&format!("{last}_{sub}")));
        return;
    }
    let mut rest = name;
    while !rest.is_empty() {
        let take = WORDS
            .iter()
            .copied()
            .find(|word| rest.starts_with(word))
            .or_else(|| rest.starts_with("pi").then_some("pi"))
            .unwrap_or(&rest[..1]);
        out.push(named(take));
        rest = &rest[take.len()..];
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Bin {
    Add,
    Sub,
    Mul,
    Div,
    Pow,
}

#[derive(Clone, Debug)]
enum Node {
    Num(f64),
    Name(String),
    /// Negated `count` times: `--x` is two negations of x.
    Neg(u32, Box<Node>),
    Bin(Bin, Box<Node>, Box<Node>),
    Call(String, Vec<Node>),
    Tuple(Vec<Node>),
}

/// The recursive-descent parser (`Parser`).
struct Parser<'t> {
    tokens: &'t [Token],
    i: usize,
    /// Bars open round what is being read: inside one, a bar closes it.
    bars: usize,
    depth: usize,
}

impl Parser<'_> {
    fn peek(&self, v: &str) -> bool {
        self.tokens.get(self.i).is_some_and(|token| token.v == v)
    }

    fn next(&mut self) -> Result<&Token, RowError> {
        let token = self.tokens.get(self.i).ok_or(RowError::Unfinished)?;
        self.i += 1;
        Ok(token)
    }

    fn expect(&mut self, v: &str) -> Result<(), RowError> {
        if self.next()?.v != v {
            return Err(RowError::Unreadable);
        }
        Ok(())
    }

    fn done(&self) -> bool {
        self.i >= self.tokens.len()
    }

    fn expression(&mut self) -> Result<Node, RowError> {
        let mut left = self.term(false)?;
        loop {
            let op = if self.peek("+") {
                Bin::Add
            } else if self.peek("-") {
                Bin::Sub
            } else {
                return Ok(left);
            };
            self.i += 1;
            left = Node::Bin(op, Box::new(left), Box::new(self.term(false)?));
        }
    }

    fn term(&mut self, stop_at_function: bool) -> Result<Node, RowError> {
        let mut left = self.unary()?;
        loop {
            let op = if self.peek("*") {
                Some(Bin::Mul)
            } else if self.peek("/") {
                Some(Bin::Div)
            } else {
                None
            };
            if let Some(op) = op {
                self.i += 1;
                left = Node::Bin(op, Box::new(left), Box::new(self.unary()?));
            } else if self.starts_factor(stop_at_function) {
                left = Node::Bin(Bin::Mul, Box::new(left), Box::new(self.power()?));
            } else {
                return Ok(left);
            }
        }
    }

    /// Whether the next token begins a factor written right after another.
    fn starts_factor(&self, stop_at_function: bool) -> bool {
        let Some(token) = self.tokens.get(self.i) else {
            return false;
        };
        if token.class == Class::Num || token.v == "(" {
            return true;
        }
        // `2|x|`: a bar opens an absolute value unless one is open already.
        if token.v == "|" {
            return self.bars == 0;
        }
        if token.class != Class::Name {
            return false;
        }
        !(stop_at_function && function(&token.v))
    }

    /// Signs before a power, read in a loop rather than one call each.
    fn unary(&mut self) -> Result<Node, RowError> {
        let mut negations = 0;
        loop {
            if self.peek("-") {
                negations += 1;
            } else if !self.peek("+") {
                break;
            }
            self.i += 1;
        }
        let node = self.power()?;
        Ok(if negations == 0 {
            node
        } else {
            Node::Neg(negations, Box::new(node))
        })
    }

    fn power(&mut self) -> Result<Node, RowError> {
        // Every way the parser nests passes through here.
        self.depth += 1;
        if self.depth > DEPTH_MAX {
            return Err(RowError::TooDeep);
        }
        let base = self.primary()?;
        let node = if self.peek("^") {
            self.i += 1;
            Node::Bin(Bin::Pow, Box::new(base), Box::new(self.unary()?))
        } else {
            base
        };
        self.depth -= 1;
        Ok(node)
    }

    fn primary(&mut self) -> Result<Node, RowError> {
        let token = self.next()?;
        let (class, v) = (token.class, token.v.clone());
        if class == Class::Num {
            // Number(v) on `\d+(\.\d*)?|\.\d+`, which Rust reads alike.
            return Ok(Node::Num(v.parse().unwrap_or(f64::NAN)));
        }
        if v == "(" {
            let mut items = vec![self.expression()?];
            while self.peek(",") {
                self.i += 1;
                items.push(self.expression()?);
            }
            self.expect(")")?;
            return Ok(if items.len() == 1 {
                items.remove(0)
            } else {
                Node::Tuple(items)
            });
        }
        if v == "|" {
            self.bars += 1;
            let inner = self.expression()?;
            self.expect("|")?;
            self.bars -= 1;
            return Ok(Node::Call("abs".into(), vec![inner]));
        }
        if class != Class::Name {
            return Err(if self.done() {
                RowError::Unfinished
            } else {
                RowError::Unreadable
            });
        }
        if function(&v) || command_points(&v).is_some() {
            return self.call(v);
        }
        Ok(Node::Name(v))
    }

    /// `sin(x)`, `sin x`, `sin 2x`, `cos^2 x` (the square of cos x),
    /// `sin^{-1} x` (arcsin x).
    fn call(&mut self, name: String) -> Result<Node, RowError> {
        let mut exponent = None;
        if self.peek("^") && function(&name) {
            self.i += 1;
            exponent = Some(self.unary()?);
        }
        let args = if self.peek("(") {
            self.i += 1;
            let mut args = vec![self.expression()?];
            while self.peek(",") {
                self.i += 1;
                args.push(self.expression()?);
            }
            self.expect(")")?;
            args
        } else if function(&name) {
            vec![self.term(true)?]
        } else {
            return Err(RowError::Unfinished);
        };
        if let (Some(inverse), Some(Node::Neg(1, inner))) = (inverse(&name), &exponent)
            && matches!(**inner, Node::Num(v) if v == 1.0)
        {
            return Ok(Node::Call(inverse.into(), args));
        }
        let node = Node::Call(name, args);
        Ok(match exponent {
            Some(exponent) => Node::Bin(Bin::Pow, Box::new(node), Box::new(exponent)),
            None => node,
        })
    }
}

fn parse(tokens: &[Token]) -> Result<Node, RowError> {
    let mut parser = Parser {
        tokens,
        i: 0,
        bars: 0,
        depth: 0,
    };
    let node = parser.expression()?;
    if !parser.done() {
        return Err(RowError::Unreadable);
    }
    Ok(node)
}

/// The first name an expression reads, depth first as `names` collects
/// them, that `allowed` refuses.
fn first_name<'n>(node: &'n Node, allowed: &dyn Fn(&str) -> bool) -> Option<&'n str> {
    match node {
        Node::Num(_) => None,
        Node::Name(name) => (!allowed(name)).then_some(name.as_str()),
        Node::Neg(_, a) => first_name(a, allowed),
        Node::Bin(_, a, b) => first_name(a, allowed).or_else(|| first_name(b, allowed)),
        Node::Call(_, items) | Node::Tuple(items) => {
            items.iter().find_map(|item| first_name(item, allowed))
        }
    }
}

/// `undefinedName`: the first name not one of `variables` or a constant.
fn undefined_name(node: &Node, variables: &[&str]) -> Option<String> {
    first_name(node, &|name| {
        variables.contains(&name) || matches!(name, "pi" | "e")
    })
    .map(str::to_owned)
}

/// One step of a compiled row, run on a stack of numbers.
#[derive(Clone, Copy)]
enum Step {
    Number(f64),
    X,
    Y,
    Neg,
    Bin(Bin),
    Call1(fn(f64) -> f64),
    Call2(fn(f64, f64) -> f64),
}

/// `ARITY`, and `log`'s optional base.
fn arity(name: &str) -> (usize, usize) {
    match name {
        "log" => (1, 2),
        "max" | "min" | "pow" | "root" => (2, 2),
        _ => (1, 1),
    }
}

/// `root(a, n)`, `\sqrt[n]{a}`: odd roots of a negative number negative.
fn root(a: f64, n: f64) -> f64 {
    if a < 0.0 && n.is_finite() && n.trunc() == n && n % 2.0 != 0.0 {
        -js_pow(-a, 1.0 / n)
    } else {
        js_pow(a, 1.0 / n)
    }
}

/// A function of `CALLS` called with `args` arguments, as its JavaScript.
fn call_step(name: &str, args: usize) -> Option<Step> {
    Some(match (name, args) {
        ("abs", _) => Step::Call1(f64::abs),
        ("acos", _) => Step::Call1(f64::acos),
        ("asin", _) => Step::Call1(f64::asin),
        ("atan", _) => Step::Call1(f64::atan),
        ("ceil", _) => Step::Call1(f64::ceil),
        ("cos", _) => Step::Call1(f64::cos),
        ("cosh", _) => Step::Call1(f64::cosh),
        ("cot", _) => Step::Call1(|a| 1.0 / a.tan()),
        ("csc", _) => Step::Call1(|a| 1.0 / a.sin()),
        ("exp", _) => Step::Call1(f64::exp),
        ("floor", _) => Step::Call1(f64::floor),
        ("ln", _) => Step::Call1(f64::ln),
        // `log(a)` is base 10; `log(a, b)` base b.
        ("log", 1) => Step::Call1(f64::log10),
        ("log", _) => Step::Call2(|a, b| a.ln() / b.ln()),
        ("max", _) => Step::Call2(js_max),
        ("min", _) => Step::Call2(js_min),
        ("pow", _) => Step::Call2(js_pow),
        ("root", _) => Step::Call2(root),
        ("sec", _) => Step::Call1(|a| 1.0 / a.cos()),
        ("sin", _) => Step::Call1(f64::sin),
        ("sinh", _) => Step::Call1(f64::sinh),
        ("sqrt", _) => Step::Call1(f64::sqrt),
        ("tan", _) => Step::Call1(f64::tan),
        ("tanh", _) => Step::Call1(f64::tanh),
        _ => return None,
    })
}

/// `compile`: an expression as steps, refused where the browser's compile
/// throws, in the order it would.
fn compile(node: &Node, steps: &mut Vec<Step>) -> Result<(), RowError> {
    match node {
        Node::Num(v) => steps.push(Step::Number(*v)),
        Node::Name(name) => steps.push(match name.as_str() {
            "x" => Step::X,
            "y" => Step::Y,
            "pi" => Step::Number(std::f64::consts::PI),
            "e" => Step::Number(std::f64::consts::E),
            _ => return Err(RowError::Undefined(name.clone())),
        }),
        Node::Neg(count, a) => {
            compile(a, steps)?;
            // Negation only flips the sign, so an even count is no change.
            if count % 2 == 1 {
                steps.push(Step::Neg);
            }
        }
        Node::Bin(op, a, b) => {
            compile(a, steps)?;
            compile(b, steps)?;
            steps.push(Step::Bin(*op));
        }
        Node::Call(name, args) => {
            // A command such as line(x) reads as a call but isn't a function.
            if !function(name) {
                return Err(RowError::Unreadable);
            }
            let (least, most) = arity(name);
            if args.len() < least || args.len() > most {
                return Err(RowError::Unreadable);
            }
            for arg in args {
                compile(arg, steps)?;
            }
            steps.push(call_step(name, args.len()).ok_or(RowError::Unreadable)?);
        }
        Node::Tuple(_) => return Err(RowError::Unreadable),
    }
    Ok(())
}

/// ECMAScript's `**` and `Math.pow`: NaN for a NaN exponent, and for ±1 to
/// an infinite power, where C's `pow` gives 1.
pub fn js_pow(base: f64, exponent: f64) -> f64 {
    if exponent.is_nan() || (base.abs() == 1.0 && exponent.is_infinite()) {
        return f64::NAN;
    }
    base.powf(exponent)
}

/// `Math.max(a, b)`: NaN when either is, and +0 over -0.
pub fn js_max(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else if a > b || (a == b && b.is_sign_negative()) {
        a
    } else {
        b
    }
}

/// `Math.min(a, b)`: NaN when either is, and -0 under +0.
pub fn js_min(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else if a < b || (a == b && a.is_sign_negative()) {
        a
    } else {
        b
    }
}

/// What a row draws (`Expression`'s kind).
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Shape {
    /// y as a function of x.
    Function,
    /// The curve where the left side less the right is 0.
    Equation,
}

/// A formula row as it is drawn (`Expression`): a function of x or an
/// implicit curve, an optional restriction on x, and its steps.
#[derive(Clone)]
pub struct Expression {
    pub shape: Shape,
    pub domain: Option<[f64; 2]>,
    steps: Vec<Step>,
    stack: Vec<f64>,
}

impl Expression {
    fn new(shape: Shape, domain: Option<[f64; 2]>, node: &Node) -> Result<Expression, RowError> {
        let mut steps = Vec::new();
        compile(node, &mut steps)?;
        Ok(Expression {
            shape,
            domain,
            steps,
            stack: Vec::new(),
        })
    }

    /// The value at (x, y): a function's at x, an equation's left side less
    /// its right.
    pub fn at(&mut self, x: f64, y: f64) -> f64 {
        // Compiled steps always find their operands.
        fn pop(stack: &mut Vec<f64>) -> f64 {
            stack.pop().unwrap_or(f64::NAN)
        }
        let stack = &mut self.stack;
        stack.clear();
        for step in &self.steps {
            let value = match *step {
                Step::Number(v) => v,
                Step::X => x,
                Step::Y => y,
                Step::Neg => -pop(stack),
                Step::Call1(f) => f(pop(stack)),
                Step::Bin(op) => {
                    let b = pop(stack);
                    let a = pop(stack);
                    match op {
                        Bin::Add => a + b,
                        Bin::Sub => a - b,
                        Bin::Mul => a * b,
                        Bin::Div => a / b,
                        Bin::Pow => js_pow(a, b),
                    }
                }
                Step::Call2(f) => {
                    let b = pop(stack);
                    let a = pop(stack);
                    f(a, b)
                }
            };
            stack.push(value);
        }
        pop(stack)
    }
}

/// `splitTop`: the first of `ops` outside brackets and braces.
fn split_top(tokens: &[Token], ops: &[&str]) -> Option<usize> {
    let mut depth = 0i64;
    for (i, token) in tokens.iter().enumerate() {
        let v = token.v.as_str();
        if v == "(" || v == "{" {
            depth += 1;
        }
        if v == ")" || v == "}" {
            depth -= 1;
        }
        if depth == 0 && ops.contains(&v) {
            return Some(i);
        }
    }
    None
}

/// `source`: the tokens' text, spaced.
fn source(tokens: &[Token]) -> String {
    tokens
        .iter()
        .map(|token| token.v.as_str())
        .collect::<Vec<_>>()
        .join(" ")
}

/// `number`: a constant, to twelve significant digits.
fn number(node: &Node) -> Result<f64, RowError> {
    if matches!(node, Node::Tuple(_)) || undefined_name(node, &[]).is_some() {
        return Err(RowError::NeedsNumber);
    }
    let value = Expression::new(Shape::Function, None, node)?.at(0.0, 0.0);
    if !value.is_finite() {
        return Err(RowError::NeedsNumber);
    }
    // `Number(value.toPrecision(12))`, which gives +0 for -0.
    Ok(if value == 0.0 {
        0.0
    } else {
        precision(value, 12)
    })
}

/// `parseDomain`: `a < x < b`, or one side, `x > a` or `x \le b`, the
/// other open. Strict and not are drawn alike.
fn parse_domain(tokens: &[Token]) -> Result<[f64; 2], RowError> {
    const COMPARE: [&str; 4] = ["<", "<=", ">", ">="];
    let below = |token: &Token| token.v.starts_with('<');
    let first = split_top(tokens, &COMPARE).ok_or(RowError::Domain)?;
    let (before, after) = (&tokens[..first], &tokens[first + 1..]);
    let less = below(&tokens[first]);
    let Some(second) = split_top(after, &COMPARE) else {
        if source(before) == "x" {
            let bound = number(&parse(after)?)?;
            return Ok(if less {
                [f64::NEG_INFINITY, bound]
            } else {
                [bound, f64::INFINITY]
            });
        }
        if source(after) == "x" {
            let bound = number(&parse(before)?)?;
            return Ok(if less {
                [bound, f64::INFINITY]
            } else {
                [f64::NEG_INFINITY, bound]
            });
        }
        return Err(RowError::Domain);
    };
    if source(&after[..second]) != "x" || below(&after[second]) != less {
        return Err(RowError::Domain);
    }
    let start = number(&parse(before)?)?;
    let end = number(&parse(&after[second + 1..])?)?;
    let [from, to] = if less { [start, end] } else { [end, start] };
    if from >= to {
        return Err(RowError::DomainOrder);
    }
    Ok([from, to])
}

/// `pointRow`'s checks: a row that reads as a point.
fn point_row(items: &[Node], name: Option<&str>, domain: bool) -> Result<(), RowError> {
    if domain || items.len() != 2 {
        return Err(RowError::Unreadable);
    }
    if name.is_some_and(|name| name.chars().count() > NAME_MAX) {
        return Err(RowError::NameTooLong);
    }
    number(&items[0])?;
    number(&items[1])?;
    Ok(())
}

/// `commandRow`'s checks: a row that reads as a command.
fn command_row(command: &'static str, count: usize, args: &[Node]) -> Result<(), RowError> {
    if command == "circle" {
        if args.len() != 2 || !matches!(args[0], Node::Name(_)) {
            return Err(RowError::Circle);
        }
        if number(&args[1])? <= 0.0 {
            return Err(RowError::Radius);
        }
        return Ok(());
    }
    for arg in args {
        if !matches!(arg, Node::Name(name) if point_name(name)) {
            return Err(RowError::Points(command));
        }
    }
    let fits = if count > 0 {
        args.len() == count
    } else {
        args.len() >= 3
    };
    if !fits {
        return Err(RowError::Points(command));
    }
    Ok(())
}

/// `functionOfX`: the names it reads checked first, so `y = x + k` says k is
/// not defined.
fn function_of_x(node: &Node, domain: Option<[f64; 2]>) -> Result<Expression, RowError> {
    if let Some(name) = undefined_name(node, &["x"]) {
        return Err(RowError::Undefined(name));
    }
    Expression::new(Shape::Function, domain, node)
}

/// `readExpression`: a stored formula row as every graph draws it, refused
/// where the browser's reader throws. Points and commands read but are not
/// formula rows.
///
/// The reader nests a chain of calls per bracket, on the caller's stack: a
/// release build reads the deepest row within the row cap (999 brackets) in
/// 1.2 MiB and stops at [DEPTH_MAX] within 2.4 MiB, a debug build in 5.5 and
/// 11 MiB (2026-12-12, Mac). Collab draws in its child's main thread, whose
/// 8 MiB stack is outside the child's data cap; a test reading deep rows
/// gives itself a thread as large.
pub fn read(latex: &str) -> Result<Expression, RowError> {
    let mut tokens = tokenize(latex)?;
    // Brackets left open at the end close themselves, as in Desmos.
    let opened = tokens.iter().filter(|token| token.v == "(").count();
    let closed = tokens.iter().filter(|token| token.v == ")").count();
    for _ in closed..opened {
        tokens.push(op(")"));
    }
    if tokens.is_empty() {
        return Err(RowError::Unfinished);
    }
    // A trailing `{a <= x <= b}` restricts x.
    let mut domain = None;
    if tokens.last().is_some_and(|token| token.v == "}") {
        let open = tokens
            .iter()
            .rposition(|token| token.v == "{")
            .ok_or(RowError::Unreadable)?;
        domain = Some(parse_domain(&tokens[open + 1..tokens.len() - 1])?);
        tokens.truncate(open);
        if tokens.is_empty() {
            return Err(RowError::Unfinished);
        }
    }
    if split_top(&tokens, &["<", ">", "<=", ">="]).is_some() {
        return Err(RowError::NotYet);
    }
    let Some(equals) = split_top(&tokens, &["="]) else {
        let node = parse(&tokens)?;
        if let Node::Tuple(items) = &node {
            point_row(items, None, domain.is_some())?;
            return Err(RowError::Unreadable);
        }
        if let Node::Call(name, args) = &node
            && let Some((command, count)) = command_points(name)
        {
            if domain.is_some() {
                return Err(RowError::Unreadable);
            }
            command_row(command, count, args)?;
            return Err(RowError::Unreadable);
        }
        // A bare expression in x is a function, as in Desmos.
        return function_of_x(&node, domain);
    };
    let (left, right) = (&tokens[..equals], &tokens[equals + 1..]);
    if left.is_empty() || right.is_empty() {
        return Err(RowError::Unfinished);
    }
    if split_top(right, &["="]).is_some() {
        return Err(RowError::Unreadable);
    }
    let lhs = source(left);
    let value = parse(right)?;
    if left.len() == 1 && point_name(&lhs) && !matches!(lhs.as_str(), "x" | "y" | "e") {
        if let Node::Tuple(items) = &value {
            point_row(items, Some(&lhs), domain.is_some())?;
            return Err(RowError::Unreadable);
        }
        return Err(RowError::NotYet);
    }
    let mentions_y = first_name(&value, &|name| name != "y").is_some();
    if function_of_x_name(&lhs) || (lhs == "y" && !mentions_y) {
        return function_of_x(&value, domain);
    }
    let node = Node::Bin(Bin::Sub, Box::new(parse(left)?), Box::new(value));
    if let Some(name) = undefined_name(&node, &["x", "y"]) {
        return Err(RowError::Undefined(name));
    }
    Expression::new(Shape::Equation, domain, &node)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn numbers_follow_javascript() {
        // node: 1 ** NaN, (-1) ** Infinity, NaN ** 0, 2 ** -1.
        assert!(js_pow(1.0, f64::NAN).is_nan());
        assert!(js_pow(-1.0, f64::INFINITY).is_nan());
        assert_eq!(js_pow(f64::NAN, 0.0), 1.0);
        assert_eq!(js_pow(2.0, -1.0), 0.5);
        // Math.max(-0, 0) is 0, Math.min(0, -0) is -0, either with NaN NaN.
        assert!(js_max(-0.0, 0.0).is_sign_positive());
        assert!(js_min(0.0, -0.0).is_sign_negative());
        assert!(js_max(f64::NAN, 1.0).is_nan());
        // (1000000000005).toPrecision(12) is '1.00000000001e+12': a tie goes up.
        assert_eq!(
            read("y=x\\{x<1000000000005\\}").unwrap().domain,
            Some([f64::NEG_INFINITY, 1000000000010.0])
        );
        // \sqrt[3]{-8} is -2; Math.log10(1000) is 3.
        assert_eq!(read("y=\\sqrt[3]{x}").unwrap().at(-8.0, 0.0), -2.0);
        assert_eq!(read("y=\\log x").unwrap().at(1000.0, 0.0), 3.0);
    }

    /// The deepest rows within the row cap (1,000 characters) read on the
    /// 8 MiB a main thread has; deeper ones are refused at [DEPTH_MAX] rather
    /// than overflow it (a debug build needs 11 MiB there, given here).
    #[test]
    fn rows_nest_as_deep_as_the_cap_allows() {
        std::thread::Builder::new()
            .stack_size(16 << 20)
            .spawn(nest_as_deep_as_the_cap_allows)
            .unwrap()
            .join()
            .unwrap();
    }

    fn nest_as_deep_as_the_cap_allows() {
        let deep = [
            format!("{}x", "(".repeat(999)),
            format!("x{}{}", "^{x".repeat(249), "}".repeat(249)),
            format!("y={}x{}", "\\frac{1}{".repeat(99), "}".repeat(99)),
            format!("y=x{}2", "^".repeat(996)),
        ];
        for row in &deep {
            assert!(row.chars().count() <= 1000);
            assert_ne!(read(row).err(), Some(RowError::TooDeep));
        }
        assert!(read(&deep[0]).is_ok());
        assert_eq!(
            read(&format!("{}x", "(".repeat(5000))).err(),
            Some(RowError::TooDeep)
        );
        assert_eq!(
            read(&format!("y=x{}2", "^".repeat(5000))).err(),
            Some(RowError::TooDeep)
        );
    }
}
