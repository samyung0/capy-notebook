//! `capy-collaboration markdown`, the child each edit's agent markdown
//! converts in (`src/markdown.rs`): the sources on stdin, the answers on
//! stdout.

#![allow(clippy::unwrap_used)]

use std::io::Write;
use std::process::{Command, Output, Stdio};

/// Production's cap per child.
const CAP: u64 = 32 << 20;

/// The child with its cap set as the server sets it, or none.
fn spawn(memory_limit: Option<u64>) -> std::process::Child {
    let mut command = Command::new(env!("CARGO_BIN_EXE_capy-collaboration"));
    command
        .arg("markdown")
        .env_clear()
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(limit) = memory_limit {
        command.env("CAPY_MARKDOWN_MEMORY_LIMIT", limit.to_string());
    }
    command.spawn().unwrap()
}

/// One edit's markdown commands through the child, as the server sends them.
fn convert(sources: &[&str], memory_limit: Option<u64>) -> Output {
    let mut child = spawn(memory_limit);
    // A child that aborts early stops reading; its exit is what is checked.
    let input = serde_json::to_vec(sources).unwrap();
    let _ = child.stdin.take().unwrap().write_all(&input);
    child.wait_with_output().unwrap()
}

/// The child's answers, one per command.
fn answers(output: &Output) -> Vec<serde_json::Value> {
    assert_eq!(
        output.status.code(),
        Some(0),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    serde_json::from_slice(&output.stdout).unwrap()
}

/// One child answers each command in order: the document as JSON with block
/// ids in the editor's `uid` shape, or its refusal's message, the fence
/// counted within its command.
#[test]
fn the_child_answers_each_command_in_order() {
    let output = convert(
        &["# Notes\n\n- a", "```quiz\nquestions: [\n```", "## Two"],
        Some(CAP),
    );
    let answers = answers(&output);
    assert_eq!(answers.len(), 3);
    let value = &answers[0]["document"]["value"];
    assert_eq!(value[0]["type"], "h1");
    assert_eq!(value[1]["listStyleType"], "disc");
    let id = value[0]["id"].as_str().unwrap();
    assert!(id.starts_with("block_") && id.len() == 17, "{id}");
    let refused = answers[1]["refused"].as_str().unwrap();
    assert!(
        refused.starts_with("fence 1 (quiz) is not YAML"),
        "{refused}"
    );
    assert_eq!(answers[2]["document"]["value"][0]["type"], "h2");
}

/// Inputs markdown-rs 1.0.0 panicked on convert: an ordered item whose raw
/// text swallowed the line ending before a bullet, and setext underlines
/// under definitions or another heading (the 2026-12-11 final review).
#[test]
fn inputs_that_panicked_markdown_rs_convert() {
    for source in [
        "1. ```\n- x",
        "- <!-- note\n1. next",
        "1) <!--\n-",
        "1. <pre>\n- x",
        "Chapter 1\n=========\n---\nSection\n-------\nText.",
        "Title\n---\n---\nIntro\n---\n",
        "[1]: https://a.test\n---\nSummary\n---\n",
        ">[a]: b\n>===\nx\n>[c]: d\n>===\nx",
    ] {
        let output = convert(&[source], Some(CAP));
        assert!(answers(&output)[0]["document"].is_object(), "{source:?}");
    }
}

/// The 2026-12-11 combined review's input: four quiz fences, each a 33 KB
/// string and 99 aliases of it, answer 13.5 MB in all, past the 12 MiB Go
/// once read of a whole answer and within the child's 32 MiB cap, up to which
/// it reads now (`markdownAnswerLimit`). Run with room to spare: the size is
/// the point.
#[test]
fn four_alias_expanded_fences_answer_past_12_mib() {
    let source = format!(
        "```quiz\nx: &a \"{}\"\nquestions:\n  - [{}]\n```\n",
        "A".repeat(33792),
        ["*a"; 99].join(", ")
    );
    let output = convert(&[source.as_str(); 4], Some(256 << 20));
    let answers = answers(&output);
    assert_eq!(answers.len(), 4);
    assert!(
        answers
            .iter()
            .all(|answer| answer["embedded"][0]["kind"] == "quiz")
    );
    let bytes = output.stdout.len();
    assert!(bytes > 12 << 20 && bytes < 32 << 20, "{bytes}");
}

/// On Linux the child's data is capped (production's 32 MiB): a conversion
/// past the cap aborts with Rust's allocation failure, which the server reads
/// as the memory limit.
#[cfg(target_os = "linux")]
#[test]
fn the_memory_cap_stops_a_conversion() {
    let source = "$a$ ".repeat(200_000);
    let output = convert(&[&source], Some(CAP));
    assert_ne!(output.status.code(), Some(0));
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(stderr.contains("memory allocation of"), "{stderr}");
}

/// Without its cap (or, on Linux, any limit it cannot apply) the child
/// converts nothing and says why (the 2026-12-11 final review): the server
/// answers that as a failed conversion.
#[test]
fn a_child_without_its_cap_converts_nothing() {
    let output = convert(&["# Notes"], None);
    assert_eq!(output.status.code(), Some(3));
    assert!(output.stdout.is_empty());
    assert_eq!(
        String::from_utf8_lossy(&output.stderr).trim(),
        "markdown limits not applied: CAPY_MARKDOWN_MEMORY_LIMIT is not a byte count"
    );
}

/// On Linux the child runs at nice 19 (Epo 2026-12-11, the third review),
/// set before it reads its source.
#[cfg(target_os = "linux")]
#[test]
fn the_child_runs_at_the_lowest_priority() {
    let mut child = spawn(Some(CAP));
    let stat = format!("/proc/{}/stat", child.id());
    // The fields after the command's closing parenthesis: niceness is the 17th.
    let nice = || {
        let text = std::fs::read_to_string(&stat).unwrap_or_default();
        text.rsplit(')')
            .next()
            .and_then(|rest| rest.split_whitespace().nth(16))
            .and_then(|field| field.parse::<i32>().ok())
    };
    let started = std::time::Instant::now();
    while nice() != Some(19) && started.elapsed() < std::time::Duration::from_secs(5) {
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
    let seen = nice();
    drop(child.stdin.take());
    let output = child.wait_with_output().unwrap();
    assert_eq!(
        seen,
        Some(19),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
}

/// Security regression (the 2026-12-11 combined review): on Linux the child
/// takes the Office engines' sandbox before it reads its sources
/// (`sources::engine::sandbox::restrict`, whose refusals
/// `tests/engine_pool.rs` checks in an engine): no_new_privs, seccomp, 64
/// descriptors and no core file.
#[cfg(target_os = "linux")]
#[test]
fn the_child_runs_inside_the_engines_sandbox() {
    let mut child = spawn(Some(CAP));
    let pid = child.id();
    let read = |file: &str| std::fs::read_to_string(format!("/proc/{pid}/{file}"));
    let field = |text: &str, name: &str| {
        text.lines()
            .find_map(|line| line.strip_prefix(name))
            .map(|value| value.split_whitespace().collect::<Vec<_>>().join(" "))
    };
    let started = std::time::Instant::now();
    let mut status = String::new();
    while field(&status, "Seccomp:").as_deref() != Some("2")
        && started.elapsed() < std::time::Duration::from_secs(5)
    {
        std::thread::sleep(std::time::Duration::from_millis(10));
        status = read("status").unwrap_or_default();
    }
    let limits = read("limits").unwrap_or_default();
    drop(child.stdin.take());
    let output = child.wait_with_output().unwrap();
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert_eq!(field(&status, "Seccomp:").as_deref(), Some("2"), "{stderr}");
    assert_eq!(
        field(&status, "NoNewPrivs:").as_deref(),
        Some("1"),
        "{stderr}"
    );
    assert_eq!(
        field(&limits, "Max open files").as_deref(),
        Some("64 64 files"),
        "{limits}"
    );
    assert_eq!(
        field(&limits, "Max core file size").as_deref(),
        Some("0 0 bytes"),
        "{limits}"
    );
}
