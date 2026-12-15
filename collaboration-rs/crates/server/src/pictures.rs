//! Question boards' pictures (`picture::draw`), each drawn in a child
//! process of this binary, `capy-collaboration picture` (Epo 2026-12-12), so
//! a board whose draw crashes, stalls or outgrows its memory fails only its
//! own request: nothing is saved, and collab and the next draw go on. The
//! board's numbers are bounded at write and by the renderer too
//! (`server_drawn`); the child is what holds for whatever the bounds miss.
//!
//! A draw is run as the markdown conversions are (`markdown.rs`): at most
//! `processes` children at once, each waiting up to its wait for a slot
//! (then [Outcome::Busy], memory admission's busy refusal), each charged at
//! its cap in collab's memory admission ([crate::memory::Path::Picture]),
//! killed past its deadline or when its request goes, with none of the
//! server's environment but the allocator's tuning. On Linux the child's
//! data is capped (`RLIMIT_DATA`), its priority lowered and the kernel told to
//! take it first, then it takes the Office engines' sandbox reading only
//! the server's faces' folder (`sources::engine::sandbox::restrict_reading`),
//! which it reads as a board needs a face. [serve] is the child.
//!
//! The child reads the board's Yjs state and its pictures' files on stdin
//! ([request]) and writes the picture or the renderer's refusal on stdout
//! ([answer]).

use std::collections::HashMap;
use std::ffi::OsString;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use tokio::io::{AsyncWrite, AsyncWriteExt, BufWriter};
use tokio::process::Command;
use tokio::sync::Semaphore;

/// Draws at once (Epo 2026-12-12): one per core the server is given
/// would let draws take the rooms' CPU.
pub const PROCESSES: usize = 2;
/// How long a draw waits for a slot (Epo 2026-12-12), before its
/// [DEADLINE].
pub const WAIT: Duration = Duration::from_secs(3);
/// How long a draw may run once started (Epo 2026-12-12): the
/// review's worst realistic board drew in 0.41 s, the fixtures in 11 to
/// 45 ms.
pub const DEADLINE: Duration = Duration::from_secs(5);
/// Each child's data cap (Epo 2026-12-12, "cap 100MiB"), `RLIMIT_DATA` on
/// Linux; the memory reserve counts both draws at it. The smallest caps
/// boards drew under (2026-12-12, Linux arm64): the fixtures 13 to 41 MiB
/// (the one with CJK and emoji the most), the review's realistic board 39,
/// ten solid-colour 2400² 16-bit PNGs 55 and an answer over a faded
/// question with a nearly 8 Mpx note 73. Combining large files and such
/// a note exceeded 100 MiB on x86_64. Picture notes now use bands above
/// 4,194,304 pixels, and a 16-bit PNG is narrowed a row at a time (22 MiB
/// for a 2400² file, not 44; 2026-12-16), so a note just under that copied
/// whole fits beside its decode (`tests/picture_child.rs` draws both). A
/// plane row is read on the child's main thread, whose stack the cap does
/// not count.
pub const MEMORY_LIMIT_BYTES: u64 = 100 << 20;

/// The child's exit code when its limits or sandbox are not applied.
const UNLIMITED: i32 = 3;
/// What the server sets on each child (never user config): its data cap and
/// the server's faces' folder.
const ENV_MEMORY_LIMIT: &str = "CAPY_PICTURE_MEMORY_LIMIT";
const ENV_SMALL: &str = "CAPY_PICTURE_SMALL";
const ENV_FONTS: &str = "CAPY_PICTURE_FONTS";
/// The answer's first byte: a picture, the board's refusal, the server's.
const DRAWN: u8 = b'P';
const REFUSED: u8 = b'B';
const FAILED: u8 = b'S';

/// How a draw ended.
#[derive(Debug, PartialEq)]
pub enum Outcome {
    Drawn(picture::Picture),
    /// The renderer refused the board, or its draw went past the deadline
    /// or the memory cap, or crashed: the board's own refusal, its message.
    Refused(String),
    /// No slot came free within the wait, or memory admission refused the
    /// child; it never started.
    Busy,
    /// The server failed (a face or the encoder, a spawn, a child without
    /// its limits): not the board's doing.
    Failed(String),
}

pub struct Drawer {
    program: PathBuf,
    args: Vec<OsString>,
    env: Vec<(OsString, OsString)>,
    fonts: PathBuf,
    wait: Duration,
    deadline: Duration,
    memory_limit_bytes: u64,
    slots: Arc<Semaphore>,
    /// Memory admission, charging each running child at its cap (always the
    /// server's; unit tests' children are not charged).
    memory: Option<Arc<crate::memory::Memory>>,
}

impl Drawer {
    /// Children of `program` with `args` (this binary and `picture`) reading
    /// the server's faces in `fonts`, at most `processes` at once, each
    /// waiting up to `wait` for its turn and then running up to `deadline`.
    pub fn new(
        program: PathBuf,
        args: Vec<OsString>,
        fonts: PathBuf,
        processes: usize,
        wait: Duration,
        deadline: Duration,
        memory_limit_bytes: u64,
    ) -> Self {
        Self {
            program,
            args,
            env: crate::markdown::child_env(std::env::vars_os()),
            fonts,
            wait,
            deadline,
            memory_limit_bytes,
            slots: Arc::new(Semaphore::new(processes)),
            memory: None,
        }
    }

    /// Charges each running child at its cap against collab's share (a
    /// transient); a child that does not fit never starts ([Outcome::Busy]).
    pub fn admitted(mut self, memory: Arc<crate::memory::Memory>) -> Self {
        self.memory = Some(memory);
        self
    }

    /// Draws `board` (a Yjs update of the whole board) with its pictures'
    /// files. Dropping the future kills the child.
    pub async fn draw(&self, board: &[u8], images: &HashMap<String, Vec<u8>>) -> Outcome {
        self.draw_frame(board, images, false).await
    }

    pub async fn draw_frame(
        &self,
        board: &[u8],
        images: &HashMap<String, Vec<u8>>,
        small: bool,
    ) -> Outcome {
        // Dropped while waiting, the acquire leaves the semaphore's queue.
        let Ok(Ok(_slot)) = tokio::time::timeout(self.wait, self.slots.acquire()).await else {
            if let Some(memory) = &self.memory {
                memory.refused(crate::memory::Path::Picture);
            }
            return Outcome::Busy;
        };
        let _charge = match &self.memory {
            Some(memory) => match memory
                .transient(
                    crate::memory::Path::Picture,
                    "picture",
                    self.memory_limit_bytes,
                )
                .await
            {
                Ok(charge) => Some(charge),
                Err(crate::memory::Busy) => return Outcome::Busy,
            },
            None => None,
        };
        let mut child = match Command::new(&self.program)
            .args(&self.args)
            .env_clear()
            .envs(self.env.iter().map(|(name, value)| (name, value)))
            .env(ENV_MEMORY_LIMIT, self.memory_limit_bytes.to_string())
            .env(ENV_FONTS, &self.fonts)
            .env(ENV_SMALL, if small { "1" } else { "0" })
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
        {
            Ok(child) => child,
            Err(error) => return Outcome::Failed(format!("picture child did not start: {error}")),
        };
        let Some(stdin) = child.stdin.take() else {
            return Outcome::Failed("picture child has no stdin".into());
        };
        let run = async {
            // A child that stops reading fails the write; its exit says why.
            let (_, output) = tokio::join!(request(stdin, board, images), child.wait_with_output());
            output
        };
        let output = match tokio::time::timeout(self.deadline, run).await {
            Err(_) => {
                return Outcome::Refused(format!(
                    "the canvas's picture took longer than {} s to draw",
                    self.deadline.as_secs_f64()
                ));
            }
            Ok(Err(error)) => return Outcome::Failed(format!("picture child failed: {error}")),
            Ok(Ok(output)) => output,
        };
        let stderr = String::from_utf8_lossy(&output.stderr);
        match output.status.code() {
            Some(0) => outcome(&output.stdout),
            Some(UNLIMITED) => Outcome::Failed(format!(
                "picture child without its limits: {}",
                crate::markdown::tail(&output.stderr)
            )),
            // Rust's allocation failure message, then an abort.
            _ if stderr.contains("memory allocation of") => Outcome::Refused(format!(
                "the canvas's picture needed more than {} MiB to draw",
                self.memory_limit_bytes >> 20
            )),
            // A panic, an abort or a signal (a stack overflow among them):
            // the board drew the renderer into it.
            _ => {
                crate::observe::log(
                    crate::observe::Level::Warn,
                    "picture child crashed",
                    serde_json::json!({
                        "status": output.status.to_string(),
                        "stderr": crate::markdown::tail(&output.stderr),
                    }),
                );
                Outcome::Refused(
                    "the canvas's picture could not be drawn: its drawing stopped".into(),
                )
            }
        }
    }
}

/// The child's input: the board's length (4 bytes, little-endian) and
/// bytes, the pictures' count, and each picture's id and file the same way.
/// Buffer the short headers and stream the files from their existing
/// buffers. A running draw no longer holds another copy of every picture.
async fn request(
    writer: impl AsyncWrite + Unpin,
    board: &[u8],
    images: &HashMap<String, Vec<u8>>,
) -> std::io::Result<()> {
    let mut out = BufWriter::new(writer);
    let length = |n: usize| u32::try_from(n).unwrap_or(u32::MAX);
    out.write_u32_le(length(board.len())).await?;
    out.write_all(board).await?;
    out.write_u32_le(length(images.len())).await?;
    for (id, file) in images {
        out.write_u32_le(length(id.len())).await?;
        out.write_all(id.as_bytes()).await?;
        out.write_u32_le(length(file.len())).await?;
        out.write_all(file).await?;
    }
    out.flush().await
}

/// A draw's request as the child reads it: the board and each picture's
/// file by id, borrowed from the bytes it came in.
type Request<'a> = (&'a [u8], HashMap<&'a str, &'a [u8]>);

/// [request] read back.
fn read_request(input: &[u8]) -> Option<Request<'_>> {
    fn take<'a>(input: &mut &'a [u8], count: usize) -> Option<&'a [u8]> {
        let (taken, rest) = input.split_at_checked(count)?;
        *input = rest;
        Some(taken)
    }
    fn count(input: &mut &[u8]) -> Option<usize> {
        let bytes = take(input, 4)?;
        usize::try_from(u32::from_le_bytes(bytes.try_into().ok()?)).ok()
    }
    let mut input = input;
    let length = count(&mut input)?;
    let board = take(&mut input, length)?;
    let mut images = HashMap::new();
    for _ in 0..count(&mut input)? {
        let length = count(&mut input)?;
        let id = std::str::from_utf8(take(&mut input, length)?).ok()?;
        let length = count(&mut input)?;
        images.insert(id, take(&mut input, length)?);
    }
    input.is_empty().then_some((board, images))
}

/// The child's answer: [DRAWN], the width and height (4 bytes each) and the
/// WebP; or [REFUSED] or [FAILED] and the message.
fn answer(drawn: Result<picture::Picture, picture::Refusal>) -> Vec<u8> {
    match drawn {
        Ok(picture) => {
            let mut out = vec![DRAWN];
            out.extend(picture.width.to_le_bytes());
            out.extend(picture.height.to_le_bytes());
            out.extend(picture.webp);
            out
        }
        // A face or the encoder failing is the server's, as before the child.
        Err(refusal @ (picture::Refusal::Fonts(_) | picture::Refusal::Encode(_))) => {
            [&[FAILED][..], refusal.to_string().as_bytes()].concat()
        }
        Err(refusal) => [&[REFUSED][..], refusal.to_string().as_bytes()].concat(),
    }
}

/// [answer] read back.
fn outcome(stdout: &[u8]) -> Outcome {
    let text = |bytes: &[u8]| String::from_utf8_lossy(bytes).into_owned();
    match stdout.split_first() {
        Some((&DRAWN, rest)) if rest.len() >= 8 => {
            let (size, webp) = rest.split_at(8);
            let side = |at: usize| {
                u32::from_le_bytes([size[at], size[at + 1], size[at + 2], size[at + 3]])
            };
            Outcome::Drawn(picture::Picture {
                webp: webp.to_vec(),
                width: side(0),
                height: side(4),
            })
        }
        Some((&REFUSED, message)) => Outcome::Refused(text(message)),
        Some((&FAILED, message)) => Outcome::Failed(format!(
            "the canvas's picture could not be drawn: {}",
            text(message)
        )),
        _ => Outcome::Failed("picture child's answer is not one".into()),
    }
}

/// The child's pictures, borrowed from its input.
struct Sent<'a>(HashMap<&'a str, &'a [u8]>);

impl picture::ImageSource for Sent<'_> {
    fn image(&self, source_id: &str) -> Option<&[u8]> {
        self.0.get(source_id).copied()
    }
}

/// The child: its limits, the faces opened in their folder, the sandbox
/// reading only that folder, then the board on stdin drawn and its answer
/// on stdout (exit 0; [UNLIMITED] its limits or sandbox not applied, 1 an
/// input it can't read or broken pipes). Runs on the main thread, whose
/// stack is outside the data cap.
pub fn serve() -> i32 {
    if let Err(error) = crate::markdown::apply_limits(ENV_MEMORY_LIMIT) {
        eprintln!("picture limits not applied: {error}");
        return UNLIMITED;
    }
    let Some(dir) = std::env::var_os(ENV_FONTS).map(PathBuf::from) else {
        eprintln!("{ENV_FONTS} is not set");
        return UNLIMITED;
    };
    let small = std::env::var(ENV_SMALL).is_ok_and(|v| v == "1");
    let fonts = match picture::Fonts::open(&dir) {
        Ok(fonts) => fonts,
        Err(error) => {
            eprintln!("picture fonts {}: {error}", dir.display());
            return 1;
        }
    };
    // After the limits, whose oom_score_adj write it would refuse.
    if let Err(error) = sources::engine::sandbox::restrict_reading(&[Path::new(&dir)]) {
        eprintln!("picture sandbox not applied: {error}");
        return UNLIMITED;
    }
    let mut input = Vec::new();
    if std::io::stdin().read_to_end(&mut input).is_err() {
        return 1;
    }
    let Some((board, images)) = read_request(&input) else {
        eprintln!("the picture request does not read");
        return 1;
    };
    let doc = yrs::Doc::new();
    {
        use yrs::Transact;
        use yrs::updates::decoder::Decode;
        let applied = yrs::Update::decode_v1(board)
            .map_err(|error| error.to_string())
            .and_then(|update| {
                doc.transact_mut()
                    .apply_update(update)
                    .map_err(|error| error.to_string())
            });
        if let Err(error) = applied {
            eprintln!("the board does not load: {error}");
            return 1;
        }
    }
    let draw = if small {
        picture::small_preview
    } else {
        picture::draw
    };
    let answer = answer(draw(&doc, &Sent(images), &fonts));
    let mut stdout = std::io::stdout().lock();
    if stdout
        .write_all(&answer)
        .and_then(|()| stdout.flush())
        .is_err()
    {
        return 1;
    }
    0
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    /// A drawer whose child is a shell script standing in for this binary's
    /// (unit tests have none; `tests/picture_child.rs` runs the real one),
    /// acting on the board it is sent: `slow` runs past any deadline, `big`
    /// fails an allocation as a child past its cap does, `crash` dies on a
    /// signal, and anything else draws a picture of four bytes.
    fn shell(deadline: Duration) -> Drawer {
        let script = r"board=$(tr -d '\000'); case $board in
            *slow*) exec sleep 30 ;;
            *big*) echo 'memory allocation of 8388608 bytes failed' >&2; kill -ABRT $$ ;;
            *crash*) kill -SEGV $$ ;;
            *) printf 'P\040\006\000\000\324\003\000\000RIFF' ;;
        esac";
        Drawer::new(
            "/bin/sh".into(),
            vec!["-c".into(), script.into()],
            "fonts".into(),
            1,
            Duration::from_secs(5),
            deadline,
            64 << 20,
        )
    }

    fn drawn() -> Outcome {
        Outcome::Drawn(picture::Picture {
            webp: b"RIFF".to_vec(),
            width: 1568,
            height: 980,
        })
    }

    /// A draw past the deadline, past the memory cap or that crashes its
    /// child is the board's refusal, with nothing drawn, and the next draw
    /// takes the slot it gave back and draws.
    #[tokio::test]
    async fn a_draw_past_its_limits_is_refused_and_the_next_draws() {
        let drawer = shell(Duration::from_millis(500));
        let none = HashMap::new();
        let started = std::time::Instant::now();
        assert_eq!(
            drawer.draw(b"slow", &none).await,
            Outcome::Refused("the canvas's picture took longer than 0.5 s to draw".into())
        );
        assert!(started.elapsed() < Duration::from_secs(2));
        assert_eq!(drawer.draw(b"ok", &none).await, drawn());
        assert_eq!(
            drawer.draw(b"big", &none).await,
            Outcome::Refused("the canvas's picture needed more than 64 MiB to draw".into())
        );
        assert_eq!(drawer.draw(b"ok", &none).await, drawn());
        assert_eq!(
            drawer.draw(b"crash", &none).await,
            Outcome::Refused("the canvas's picture could not be drawn: its drawing stopped".into())
        );
        assert_eq!(drawer.draw(b"ok", &none).await, drawn());
        assert_eq!(drawer.slots.available_permits(), 1);
    }

    /// A draw waits for a slot before memory admission charges its child
    /// (review N6), so a draw waiting behind another holds no charge, and
    /// one that finds no slot within its wait is counted refused.
    #[tokio::test]
    async fn a_draw_waiting_for_a_slot_holds_no_charge() {
        use crate::memory::{MIB, Memory, Reading};
        let memory = Arc::new(Memory::new(
            1024 * MIB,
            32 * MIB,
            Box::new(|| Ok(Reading { rss: 0, swap: 0 })),
            Arc::new(|| {}),
        ));
        let drawer = Arc::new(shell(Duration::from_secs(5)).admitted(memory.clone()));
        let held = drawer.slots.clone().acquire_owned().await.expect("slot");
        let waiting = tokio::spawn({
            let drawer = drawer.clone();
            async move { drawer.draw(b"ok", &HashMap::new()).await }
        });
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert!(!waiting.is_finished());
        assert_eq!(memory.in_flight(), 0);
        drop(held);
        assert_eq!(waiting.await.unwrap(), drawn());
        assert_eq!(memory.in_flight(), 0);
    }

    /// The board and its pictures read back as sent; anything after them,
    /// or a length past the end, does not read.
    #[tokio::test]
    async fn a_request_reads_back() {
        let images = HashMap::from([
            ("a".to_owned(), vec![9; 64 * 1024]),
            ("b".to_owned(), Vec::new()),
        ]);
        let mut sent = Vec::new();
        request(&mut sent, b"board", &images).await.unwrap();
        let (board, read) = read_request(&sent).unwrap();
        assert_eq!(board, b"board");
        assert_eq!(read.len(), images.len());
        for (id, file) in &images {
            assert_eq!(read[id.as_str()], file.as_slice());
        }
        assert!(read_request(&[sent.as_slice(), &[0]].concat()).is_none());
        assert!(read_request(&sent[..sent.len() - 1]).is_none());
    }

    /// Each answer reads back as its outcome: the picture, the board's
    /// refusal, the server's.
    #[test]
    fn answers_read_back() {
        let picture = picture::Picture {
            webp: vec![9, 8],
            width: 1568,
            height: 980,
        };
        assert_eq!(
            outcome(&answer(Ok(picture.clone()))),
            Outcome::Drawn(picture)
        );
        let refusal = picture::Refusal::Unsupported("mindmap elements".into());
        assert_eq!(
            outcome(&answer(Err(refusal.clone()))),
            Outcome::Refused(refusal.to_string())
        );
        assert!(matches!(
            outcome(&answer(Err(picture::Refusal::Encode("x".into())))),
            Outcome::Failed(message) if message.ends_with("could not be encoded: x")
        ));
        assert!(matches!(outcome(b""), Outcome::Failed(_)));
    }
}
