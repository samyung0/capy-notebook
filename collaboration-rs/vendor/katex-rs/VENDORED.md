# katex-rs, vendored

The board picture renderer's formula engine (`crates/picture`,
todo-canvas-picture-renderer.md §5, §5a).

- **Source**: the crates.io package `katex-rs` 0.4.0 (sha256
  `db78713eb8ac17c98cc5c9b1ad051bce869bbf45d2c6f15ab7a32f9990ddade9`),
  built from github.com/katex-rs/katex-rs at `e187585bb99aa7c9273a426bc376fc2482d679a7`
  (`crates/katex`). It tracks KaTeX 0.19.1.
- **Licence**: MIT. The package names `../../LICENSE` but does not ship it;
  `LICENSE` here is the repository's file at that commit.
- **Left out**: `tests/`, `benches/`, and so their `[[test]]`/`[[bench]]`
  targets and dev-dependencies in `Cargo.toml`; `Cargo.toml.orig`.
- **Coupled with the app's KaTeX**: 0.4.0 ↔ KaTeX 0.19.1. Neither is upgraded
  alone; `crates/picture`'s version-pair test fails until both move.

## Local changes

Each makes katex-rs accept, refuse and lay out exactly what the app's KaTeX
does (the parity test, `crates/picture/src/kinds/formula/tests.rs`, over
`crates/picture/fixtures/katex/`).

1. `src/parser/mod.rs` `parse_size_with_unit`: a size is found anywhere in
   its text, as KaTeX's unanchored `exec` finds it; upstream anchored it at
   the start. KaTeX reads `\rule.3em]{1em}` (a stale lookahead puts `]`
   before `1em`); upstream refused it (hostile corpus 1682).
2. No fused multiply-add: every `mul_add` written as KaTeX's own `a * b + c`
   in its order of operations, so lengths round as JavaScript's do
   (`src/delimiter.rs` stacked and `\left…\right` delimiters,
   `src/macros/builtins.rs` `\LaTeX`'s raise, `src/functions/arrow.rs`
   extensible arrows, `src/functions/supsub.rs` script shifts,
   `src/functions/genfrac.rs` fraction clearances). Upstream's FMA moved some
   ems in the fourth decimal (hostile corpus 2598: a pstrut of 5.0107em where
   KaTeX writes 5.0108em).

With both, on 2026-12-10, all 870 accepted corpus inputs gave the same HTML
as KaTeX 0.19.1 (attribute order aside), and the accepted and refused sets
were equal over all 3,073.
