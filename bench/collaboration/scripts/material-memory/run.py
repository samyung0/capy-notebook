#!/usr/bin/env python3
"""Material-memory run (2026-12-11): what the collaboration server's resident
memory goes to per kind of material, on the production box's cores and glibc
settings (bench/collaboration/reports/2026-12-11-material-memory.md).

The stack is deploy/docker-compose.e2e.yml with compose.yml beside this file
(Compose project cm-mem; the images cm-mem-collaboration:a and
cm-mem-server:a, built from one commit). Each case restarts the
collaboration container, so it starts from a fresh process, then reads the
process's memory (/proc/<pid>/smaps_rollup, status) at each step:

  idle           a fresh process, with and without the markdown converter
  notes          Plate notes: typical (bootstrapped), at the content cap
                 (bootstrapped), typed live to the node cap; extra clients
  note-grow      typing into the loaded typed note
  cards          flashcard sets: typical and at the cap (bootstrapped), typed
  quizzes        quizzes (content and keys rooms): typical and at the cap,
                 typing into one
  canvases       canvases (bytes rooms) drawn live: typical and at the cap,
                 loaded again, extra readers
  canvas-live    a live board while its writer stays, its fold, paced drawing
  picture        question canvas draws (/internal/boards/question)
  picture-board  a drawn canvas's state sent as a question board
  markdown       the agent markdown converter (V8)
  agent          agent edits of notes and quizzes with no room loaded, and a
                 board agent edit (which loads its room)

Usage: run.py up | <case> [<case> ...] | down. Records go to
runs/records.jsonl, one JSON object per reading; summary.py prints them as a
table. The peer client is client.mjs bundled with yjs (client.bundle.mjs,
made on the developer machine with esbuild) and run in node:22-alpine on core
0. swap.mjs times reading memory back from the host's swap.
"""

import base64
import json
import os
import queue
import secrets
import subprocess
import sys
import threading
import time
import urllib.request

W = os.environ.get("CM_HOME", "/root/cm-mem")
SRC = f"{W}/src"
PROJECT = "cm-mem"
RECORDS = f"{W}/runs/records.jsonl"
SECRETS = f"{W}/runs/secrets.json"
NETWORK = f"{PROJECT}_default"
PROTOCOL = 51
USER = "u_owner"
ORIGIN = "http://memory.test"
API = "http://127.0.0.1:18080"
COLLAB = "http://127.0.0.1:11234"
GUARD_AVAILABLE_KB = 600 * 1024
NOTE_NODE_CAP = 9_900


def log(*parts):
    print(time.strftime("%H:%M:%S", time.gmtime()), *parts, flush=True)


def append(record):
    os.makedirs(os.path.dirname(RECORDS), exist_ok=True)
    with open(RECORDS, "a") as f:
        f.write(json.dumps(record, separators=(",", ":")) + "\n")


def run(cmd, check=True, env=None, input=None, timeout=900):
    result = subprocess.run(cmd, env=env, input=input, capture_output=True, text=True, timeout=timeout)
    if check and result.returncode != 0:
        raise RuntimeError(f"{' '.join(cmd)}: {result.returncode}\n{result.stdout}\n{result.stderr}")
    return result


def secrets_env():
    if not os.path.exists(SECRETS):
        os.makedirs(os.path.dirname(SECRETS), exist_ok=True)
        with open(SECRETS, "w") as f:
            json.dump({name: secrets.token_hex(24) for name in
                       ("E2E_AUTH_SECRET", "SHARE_LINK_SECRET", "COLLABORATION_SECRET")}, f)
    with open(SECRETS) as f:
        return json.load(f)


def compose_env(markdown=True):
    env = dict(os.environ)
    env.update(secrets_env())
    env["CM_MARKDOWN_BUNDLE"] = "/usr/local/share/capy/markdown.bundle.js" if markdown else ""
    return env


def compose(*args, markdown=True, **kw):
    return run(["docker", "compose", "-p", PROJECT, "-f", f"{SRC}/deploy/docker-compose.e2e.yml",
                "-f", f"{W}/box/compose.yml", *args], env=compose_env(markdown), **kw)


def psql(sql):
    return compose("exec", "-T", "db", "psql", "-U", "capy", "-d", "capy", "-v", "ON_ERROR_STOP=1",
                   "-qAt", input=sql).stdout


# ------------------------------------------------------------------ memory


def kv(path):
    out = {}
    with open(path) as f:
        for line in f:
            key, _, value = line.partition(":")
            out[key.strip()] = value.strip()
    return out


def kib(value):
    return int(value.split()[0])


def collab_pid():
    return int(run(["docker", "inspect", "-f", "{{.State.Pid}}", f"{PROJECT}-collaboration-1"]).stdout)


def cgroup(pid):
    with open(f"/proc/{pid}/cgroup") as f:
        return "/sys/fs/cgroup" + f.read().strip().split(":", 2)[2]


def read_int(path):
    try:
        with open(path) as f:
            return int(f.read().split()[0])
    except (OSError, ValueError):
        return None


def mem(pid):
    """The process's memory in MiB, with its children's (Office engines)."""
    smaps = kv(f"/proc/{pid}/smaps_rollup")
    status = kv(f"/proc/{pid}/status")
    children = run(["pgrep", "-P", str(pid)], check=False).stdout.split()
    child_rss = sum(kib(kv(f"/proc/{c}/status").get("VmRSS", "0 kB")) for c in children if os.path.exists(f"/proc/{c}"))
    cg = cgroup(pid)
    meminfo = kv("/proc/meminfo")
    return {
        "rss": kib(smaps["Rss"]) / 1024,
        "anon": kib(smaps["Anonymous"]) / 1024,
        "hwm": kib(status["VmHWM"]) / 1024,
        "swap": kib(status.get("VmSwap", "0 kB")) / 1024,
        "children": len(children),
        "child_rss": child_rss / 1024,
        "cg_current": (read_int(f"{cg}/memory.current") or 0) / 2**20,
        "cg_peak": (read_int(f"{cg}/memory.peak") or 0) / 2**20,
        "host_available": kib(meminfo["MemAvailable"]) / 1024,
    }


def reset_peak(pid):
    with open(f"/proc/{pid}/clear_refs", "w") as f:
        f.write("5")


def guard():
    available = kib(kv("/proc/meminfo")["MemAvailable"])
    if available < GUARD_AVAILABLE_KB:
        raise RuntimeError(f"host available memory {available} KiB under the guard")


class Case:
    """One case on a fresh collaboration process: readings against its idle
    baseline."""

    def __init__(self, name, markdown=True):
        self.name = name
        guard()
        compose("up", "-d", "--no-build", "--force-recreate", "collaboration", markdown=markdown)
        wait_healthy()
        time.sleep(10)
        self.pid = collab_pid()
        self.base = mem(self.pid)
        self.read("fresh")
        # One small room loaded and unloaded: its unload's trim gives back the
        # free heap a fresh process carries, so every reading after it is
        # against a trimmed idle process.
        (warm,) = make("note", "warm", 1, note_content(1, 10))
        client = Client("hold", room(warm), 1, "write")
        client.wait("held", 120)
        client.go()
        client.done()
        self.settle()
        self.base = mem(self.pid)
        self.read("baseline")

    def read(self, step, **extra):
        guard()
        m = mem(self.pid)
        record = {"case": self.name, "step": step, "t": time.time(), **m,
                  "above": round(m["rss"] - self.base["rss"], 2),
                  "anon_above": round(m["anon"] - self.base["anon"], 2), **extra}
        append(record)
        log(self.name, step, f"rss {m['rss']:.1f} (+{record['above']:.1f}) anon +{record['anon_above']:.1f}"
            f" hwm {m['hwm']:.1f}", {k: v for k, v in extra.items() if k != "detail"})
        return record

    def peak(self):
        reset_peak(self.pid)

    def settle(self, room_count=0, seconds=8):
        """Waits for the rooms to unload and the trim after them (spaced 5 s)."""
        deadline = time.time() + 120
        while time.time() < deadline:
            if rooms_loaded() == 0:
                break
            time.sleep(1)
        time.sleep(seconds)


def wait_healthy(timeout=180):
    deadline = time.time() + timeout
    while time.time() < deadline:
        state = run(["docker", "inspect", "-f", "{{.State.Health.Status}}", f"{PROJECT}-collaboration-1"],
                    check=False).stdout.strip()
        if state == "healthy":
            return
        time.sleep(1)
    raise RuntimeError("collaboration never became healthy")


def metric(name):
    """One of the server's /metrics values (-1 when unreadable)."""
    try:
        request = urllib.request.Request(f"{COLLAB}/metrics", headers={
            "x-collaboration-secret": secrets_env()["COLLABORATION_SECRET"]})
        with urllib.request.urlopen(request, timeout=5) as response:
            text = response.read().decode()
    except OSError:
        return -1
    for line in text.splitlines():
        if line.startswith(f"{name} "):
            return int(float(line.split()[1]))
    return -1


def rooms_loaded():
    """Loaded rooms, from the server's /metrics."""
    return metric("capy_collaboration_active_rooms")


# ------------------------------------------------------------------ client


class Client:
    """client.mjs in a container of its own on core 0."""

    def __init__(self, *args, env_extra=None):
        s = secrets_env()
        env = {
            **(env_extra or {}),
            "COLLAB_URL": "ws://collaboration:1234/",
            "COLLAB_ORIGIN": ORIGIN,
            "COLLABORATION_SECRET": s["COLLABORATION_SECRET"],
            "PROTOCOL": str(PROTOCOL),
            "USER_ID": USER,
        }
        cmd = ["docker", "run", "--rm", "-i", "--network", NETWORK, "--cpuset-cpus", "0",
               "-v", f"{W}/client:/c:ro"]
        for key, value in env.items():
            cmd += ["-e", f"{key}={value}"]
        cmd += ["node:22-alpine", "node", "--max-old-space-size=3072", "/c/client.bundle.mjs", *map(str, args)]
        self.args = args
        self.proc = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                     stderr=subprocess.STDOUT, text=True)
        self.events = queue.Queue()
        threading.Thread(target=self._read, daemon=True).start()

    def _read(self):
        for line in self.proc.stdout:
            try:
                self.events.put(json.loads(line))
            except json.JSONDecodeError:
                self.events.put({"event": "text", "text": line.rstrip()})
        self.events.put({"event": "exit"})

    def wait(self, name, timeout=3600):
        deadline = time.time() + timeout
        while True:
            event = self.events.get(timeout=max(1, deadline - time.time()))
            if event["event"] == name:
                return event
            if event["event"] in ("error", "exit"):
                raise RuntimeError(f"client {self.args[:2]}: {event}")
            if event["event"] == "progress":
                log("  ", json.dumps(event)[:200])
            elif event["event"] == "text":
                log("  client:", event["text"][:300])

    def go(self):
        self.proc.stdin.write("\n")
        self.proc.stdin.flush()

    def done(self, timeout=120):
        self.wait("left", timeout)
        self.proc.wait(timeout=timeout)


def post(path, body, timeout=600):
    """An internal route under the collaboration secret: status, answer, ms."""
    data = json.dumps(body).encode()
    request = urllib.request.Request(f"{COLLAB}{path}", data=data, method="POST", headers={
        "content-type": "application/json",
        "x-collaboration-secret": secrets_env()["COLLABORATION_SECRET"],
    })
    started = time.time()
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            answer = json.loads(response.read() or b"null")
            status = response.status
    except urllib.error.HTTPError as error:
        answer = error.read().decode()[:500]
        status = error.code
    return status, answer, round((time.time() - started) * 1000)


# ----------------------------------------------------------------- content


WORDS = ("Light reactions in the thylakoid make ATP and NADPH; the Calvin cycle needs "
         "carbon fixation by the enzyme rubisco. ").split()


def text(chars, salt=0):
    out, n = [], salt
    while sum(len(w) + 1 for w in out) < chars:
        out.append(WORDS[n % len(WORDS)])
        n += 7
    return " ".join(out)[:chars]


def note_content(paragraphs, chars):
    return {"schemaVersion": 1, "value": [
        {"type": "p", "id": f"p{i}", "children": [{"text": text(chars, i)}]} for i in range(paragraphs)]}


def cards_content(count, front, back):
    return {"schemaVersion": 1, "value": [{"type": "flashcards", "id": "flashcards", "children": [
        {"type": "flashcard", "id": f"c{i}", "children": [
            {"type": "flashcard_front", "children": [{"text": text(front, i)}]},
            {"type": "flashcard_back", "children": [{"text": text(back, i + 3)}]},
        ]} for i in range(count)]}]}


def quiz_content(count, chars):
    def question(i):
        qid = f"q{i}"
        return {"type": "quiz_question", "id": qid, "children": [{"text": ""}], "question": {
            "id": qid, "layout": "paper", "labels": "letters", "stem": [],
            "parts": [{"id": f"{qid}-p", "blocks": [{"type": "text", "text": text(chars, i)}],
                       "answer": {"type": "mcq", "options": ["Nucleus", "Ribosome", "Golgi body", "Vacuole"],
                                  "correct": [i % 4]},
                       "marks": 1, "solution": []}]}}
    return {"schemaVersion": 1, "value": [{"type": "quiz", "id": "quiz",
                                           "children": [question(i) for i in range(count)]}]}


def make(kind, prefix, count, content):
    """`count` materials of u_owner's, `<prefix>-<n>`, with `content`; their
    room names (schema 1: never trashed)."""
    body = json.dumps(content).replace("'", "''")
    ids = [f"mm_{prefix}_{n}" for n in range(count)]
    values = ",".join(f"('{i}', '{USER}', '{kind}', 'Memory {i}', '{body}'::jsonb, 'private')" for i in ids)
    psql(f"INSERT INTO materials (id, created_by, kind, title, content, privacy) VALUES {values} "
         "ON CONFLICT (id) DO NOTHING;")
    return ids


def make_canvases(prefix, count):
    ids = [f"mm_{prefix}_{n}" for n in range(count)]
    values = ",".join(f"('{i}')" for i in ids)
    psql("INSERT INTO materials (id, created_by, kind, title, content, privacy) "
         f"SELECT v.id, '{USER}', 'canvas', 'Memory ' || v.id, t.content, 'private' "
         f"FROM (VALUES {values}) AS v(id), (SELECT content FROM materials WHERE id='{template()}') t "
         "ON CONFLICT (id) DO NOTHING;")
    return ids


def template():
    with open(f"{W}/runs/template.txt") as f:
        return f.read().strip()


def room(material_id, keys=False):
    return f"{'keys' if keys else 'material'}:{material_id}:schema:1"


def stored(ids):
    """Each material's stored Yjs bytes: base state plus update rows, its
    quiz keys document's too."""
    quoted = ",".join(f"'{i}'" for i in ids)
    out = psql(
        "SELECT d.material_id, coalesce(length(d.state),0) "
        "+ (SELECT coalesce(sum(length(u.update)),0) FROM material_yjs_updates u WHERE u.material_id=d.material_id) "
        "+ coalesce((SELECT length(k.state) FROM material_yjs_keys k WHERE k.material_id=d.material_id),0) "
        "+ (SELECT coalesce(sum(length(u.update)),0) FROM material_yjs_key_updates u WHERE u.material_id=d.material_id) "
        f"FROM material_yjs_documents d WHERE d.material_id IN ({quoted});")
    rows = {}
    for line in out.strip().splitlines():
        mid, total = line.split("|")
        rows[mid] = int(total)
    return rows


# ------------------------------------------------------------------- cases


def hold(case, rooms, step, per_room=1, access="write", extra=None):
    """Joins every room (one socket each unless `per_room`), reads; leaves."""
    case.peak()
    client = Client("hold", ",".join(rooms), per_room, access)
    held = client.wait("held", 1800)
    record = case.read(step, rooms=len(rooms), sockets=held["sockets"], stateBytes=held["stateBytes"],
                       largest=held["largest"], readyMs=held["readyMs"], **(extra or {}))
    return client, record


def leave(case, *clients, step="unloaded"):
    for client in clients:
        client.go()
    for client in clients:
        client.done()
    case.settle()
    return case.read(step)


def trimmed(case, rooms, label):
    """The loaded rooms read again 7 s on (once a trim their loads asked for
    ran), then after a tiny note's unload trimmed (what any trim gives back
    with the rooms still loaded)."""
    time.sleep(7)
    case.read(f"{label} +7s")
    (warm,) = make("note", "warm", 1, note_content(1, 10))
    client = Client("hold", room(warm), 1, "write")
    client.wait("held", 120)
    client.go()
    client.done()
    deadline = time.time() + 60
    while time.time() < deadline and rooms_loaded() > len(rooms):
        time.sleep(1)
    time.sleep(7)
    case.read(f"{label} trimmed")


def bootstrap_and_load(case, rooms, label, clients_on_one=0):
    """First holds bootstrap the rooms from content; then they load from
    their stored state, read as loaded and trimmed."""
    c, _ = hold(case, rooms, f"{label}:bootstrapped")
    leave(case, c, step=f"{label}:bootstrapped-unloaded")
    c, loaded = hold(case, rooms, f"{label}:loaded")
    trimmed(case, rooms, f"{label}:loaded")
    extra = []
    if clients_on_one:
        for access in ("read", "write"):
            e, _ = hold(case, rooms[:1], f"{label}:+{clients_on_one} {access}", per_room=clients_on_one, access=access)
            extra.append(e)
    leave(case, c, *extra, step=f"{label}:unloaded")
    return loaded


def case_idle():
    Case("idle")
    time.sleep(20)
    Case("idle-no-markdown", markdown=False)
    compose("up", "-d", "--no-build", "--force-recreate", "collaboration")
    wait_healthy()


def case_notes():
    case = Case("notes")
    ids = make("note", "note_typ", 50, note_content(30, 300))
    bootstrap_and_load(case, [room(i) for i in ids], "note typical x50")
    case.read("note typical stored", detail=sum(stored(ids).values()))
    ids = make("note", "note_cap", 4, note_content(1000, 1900))
    bootstrap_and_load(case, [room(i) for i in ids], "note cap x4", clients_on_one=30)
    case.read("note cap stored", detail=sum(stored(ids).values()))

    case = Case("note-typed")
    (mid,) = make("note", "note_typed", 1, note_content(1, 1))
    case.peak()
    client = Client("note", room(mid), 2000, NOTE_NODE_CAP)
    built = client.wait("built", 3600)
    case.read("note typed live", built={k: built[k] for k in ("updates", "sentBytes", "stateBytes", "tabs", "nodes", "ms")})
    leave(case, client, step="note typed unloaded")
    c, _ = hold(case, [room(mid)], "note typed loaded")
    e, _ = hold(case, [room(mid)], "note typed +30 write", per_room=30)
    leave(case, c, e, step="note typed reloaded-unloaded")
    case.read("note typed stored", detail=stored([mid]))
    case_note_grow()


def case_note_grow():
    """Typing into the loaded typed note (at its node cap): growth per typed
    character, in a paragraph that already exists."""
    case = Case("note-grow")
    mid = "mm_note_typed_0"
    c, _ = hold(case, [room(mid)], "note typed loaded")
    case.peak()
    typer = Client("type", room(mid), 20000)
    built = typer.wait("built", 1800)
    case.read("note grow +20000 chars", built={k: built[k] for k in ("updates", "sentBytes", "stateBytes", "ms")})
    leave(case, c, typer, step="note grow unloaded")


def case_cards():
    case = Case("cards")
    ids = make("flashcards", "cards_typ", 50, cards_content(50, 40, 120))
    bootstrap_and_load(case, [room(i) for i in ids], "cards typical x50")
    case.read("cards typical stored", detail=sum(stored(ids).values()))
    ids = make("flashcards", "cards_cap", 4, cards_content(1800, 100, 850))
    bootstrap_and_load(case, [room(i) for i in ids], "cards cap x4", clients_on_one=30)
    case.read("cards cap stored", detail=sum(stored(ids).values()))

    case = Case("cards-typed")
    (mid,) = make("flashcards", "cards_typed", 1, cards_content(1, 4, 4))
    case.peak()
    client = Client("cards", room(mid), 600, 40, 160)
    built = client.wait("built", 3600)
    case.read("cards typed live", built={k: built[k] for k in ("updates", "sentBytes", "stateBytes", "tabs", "ms")})
    leave(case, client, step="cards typed unloaded")
    c, _ = hold(case, [room(mid)], "cards typed loaded")
    leave(case, c, step="cards typed reloaded-unloaded")
    case.read("cards typed stored", detail=stored([mid]))


def case_quizzes():
    case = Case("quizzes")
    ids = make("quiz", "quiz_typ", 25, quiz_content(20, 300))
    bootstrap_and_load(case, [room(i, keys) for i in ids for keys in (False, True)], "quiz typical x25")
    case.read("quiz typical stored", detail=sum(stored(ids).values()))
    ids = make("quiz", "quiz_cap", 4, quiz_content(150, 12000))
    bootstrap_and_load(case, [room(i, keys) for i in ids for keys in (False, True)], "quiz cap x4", clients_on_one=30)
    case.read("quiz cap stored", detail=sum(stored(ids).values()))
    c, _ = hold(case, [room(ids[0]), room(ids[0], True)], "quiz cap loaded for typing")
    case.peak()
    typer = Client("type", room(ids[0]), 5000)
    typer.wait("built", 1800)
    case.read("quiz grow +5000 chars")
    leave(case, c, typer, step="quiz grow unloaded")


def draw(case, mid, strokes, shapes_every, cap, label):
    case.peak()
    client = Client("board", room(mid), strokes, shapes_every, cap)
    built = client.wait("built", 7200)
    case.read(f"{label} live", built={k: built[k] for k in ("updates", "sentBytes", "stateBytes", "tabs", "strokes", "shapes", "ms")})
    leave(case, client, step=f"{label} unloaded")


def case_canvases():
    case = Case("canvas-typical")
    ids = make_canvases("canvas_t2", 20)
    for n, mid in enumerate(ids):
        client = Client("board", room(mid), 700, 10, 1 << 30)
        client.wait("built", 1800)
        client.go()
        client.done()
        if n == 0:
            case.read("canvas typical one drawn")
    case.settle()
    case.read("canvas typical drawn x20, unloaded")
    c, _ = hold(case, [room(i) for i in ids], "canvas typical x20 loaded")
    leave(case, c, step="canvas typical x20 unloaded")
    case.read("canvas typical stored", detail=sum(stored(ids).values()))

    case = Case("canvas-cap")
    ids = make_canvases("canvas_c2", 4)
    for n, mid in enumerate(ids):
        draw(case, mid, 7000, 10, 4_000_000, f"canvas cap {n}")
    case.read("canvas cap stored", detail=stored(ids))
    case = Case("canvas-cap-load")
    c, _ = hold(case, [room(ids[0])], "canvas cap x1 loaded")
    e, _ = hold(case, [room(ids[0])], "canvas cap +30 read", per_room=30, access="read")
    leave(case, c, e, step="canvas cap x1 unloaded")
    c, _ = hold(case, [room(i) for i in ids], "canvas cap x4 loaded")
    leave(case, c, step="canvas cap x4 unloaded")


def markdown_source(paragraphs):
    """Agent-style markdown: headings, paragraphs with marks, lists, a table,
    inline and display formulas; about 1 KB a paragraph."""
    parts = []
    for n in range(paragraphs):
        if n % 20 == 0:
            parts.append(f"## Section {n // 20}")
        parts.append(f"Paragraph {n} with **bold**, *italic* and $x^{n % 9}$ " + text(900, n))
        if n % 10 == 5:
            parts.append("- one\n- two\n  - nested\n- three")
        if n % 25 == 12:
            parts.append("| a | b |\n| --- | --- |\n| 1 | 2 |")
            parts.append("$$\\int_0^1 x^2 \\, dx$$")
    return "\n\n".join(parts)


def case_markdown():
    """The agent's markdown import in collab's V8: resident and peak around a
    100 KB and a 1 MB conversion (its input limit), and after."""
    case = Case("markdown")
    for label, paragraphs in (("100 KB", 100), ("100 KB again", 100), ("1 MB", 1000), ("1 MB again", 1000)):
        source = markdown_source(paragraphs)
        case.peak()
        status, answer, ms = post("/internal/markdown/convert", {"markdown": source[: (1 << 20) - 1]})
        case.read(f"markdown {label}", status=status, ms=ms, chars=len(source),
                  answer=str(answer)[:300] if status != 200 else "ok")
        time.sleep(7)
        case.read(f"markdown {label} +7s")


def case_canvas_live():
    """Where a live-drawn board's memory goes: a writer draws 2,000 strokes
    and stays while the room idles; a reader joins; the board unloads (its
    fold) and loads again; then 2,000 more strokes at a person's pace."""
    case = Case("canvas-live")
    (mid,) = make_canvases("canvas_live", 1)
    logged = lambda: {"logBytes": metric("capy_collaboration_room_log_bytes")}
    writer = Client("board", room(mid), 2000, 10, 1 << 30)
    built = writer.wait("built", 1800)
    case.read("canvas live 2000 strokes, writer stays", **logged(),
              built={k: built[k] for k in ("updates", "sentBytes", "stateBytes", "ms")})
    for wait in (15, 45):
        time.sleep(wait - (15 if wait == 45 else 0))
        case.read(f"canvas live +{wait}s idle", **logged())
    reader, _ = hold(case, [room(mid)], "canvas live +1 reader")
    leave(case, writer, reader, step="canvas live unloaded")
    loaded, _ = hold(case, [room(mid)], "canvas live reloaded")
    case.peak()
    paced = Client("board", room(mid), 2000, 10, 1 << 30, env_extra={"STROKE_PAUSE_MS": "20"})
    built = paced.wait("built", 1800)
    case.read("canvas live +2000 paced strokes", **logged(),
              built={k: built[k] for k in ("updates", "sentBytes", "stateBytes", "ms")})
    time.sleep(15)
    case.read("canvas live paced +15s idle", **logged())
    leave(case, paced, loaded, step="canvas live paced unloaded")
    loaded, _ = hold(case, [room(mid)], "canvas live reloaded again")
    leave(case, loaded, step="canvas live reloaded unloaded")
    case.read("canvas live stored", detail=stored([mid]))


def ops_board():
    """A question canvas with a bit of most kinds the agent writes (records as
    board_agent's tests write them), CJK text included, which loads the
    server's CJK faces on first use."""
    add = lambda record: {"op": "add", "record": record}
    return [
        add({"type": "shape", "id": "s1", "shapeType": "rect", "x": 40, "y": 40, "w": 200, "h": 120,
             "text": "Cell 细胞", "fillColor": "#1e96eb"}),
        add({"type": "shape", "id": "s2", "x": 300, "y": 40, "w": 80, "h": 80, "shapeType": "ellipse"}),
        add({"type": "connector", "id": "c1", "source": {"id": "s1"}, "target": {"id": "s2"}, "mode": 0,
             "text": "joins", "rearEndpointStyle": "Arrow"}),
        add({"type": "text", "id": "t1", "x": 40, "y": 200, "w": 400, "h": 30, "text": "光合作用 photosynthesis",
             "fontSize": 24}),
        add({"type": "formula", "id": "f1", "x": 500, "y": 40, "w": 160, "h": 40, "latex": "\\frac{1}{2}bh"}),
        add({"type": "plane", "id": "pl", "x": 0, "y": 300, "w": 320, "h": 240, "x0": 0, "y0": 0, "ppu": 20,
             "elements": [{"id": "A", "type": "point", "coords": [0, 0], "name": "A"},
                          {"id": "B", "type": "point", "coords": [4, 0], "name": "B"},
                          {"id": "C", "type": "point", "coords": [0, 3], "name": "C"},
                          {"id": "tri", "type": "polygon", "points": ["A", "B", "C"], "shade": True}]}),
        add({"type": "chart", "id": "bars", "x": 400, "y": 300, "w": 240, "h": 160, "kind": "bar",
             "axisMax": 10, "axisStep": 2, "bars": [{"id": "b1", "label": "Mon", "value": 3},
                                                    {"id": "b2", "label": "Tue", "value": 5}]}),
        add({"type": "note", "id": "n1", "x": 700, "y": 300, "w": 240, "h": 160, "blocks": [
            {"type": "h3", "text": "Given"}, {"type": "paragraph", "text": "ATP 和 NADPH"}]}),
    ]


def case_picture():
    case = Case("picture")
    img = f"{W}/images"
    for label, ops, files in (
        ("small board", ops_board(), []),
        ("small board again", ops_board(), []),
        ("10 jpeg 2400px", None, [f"jpg{i}.jpg" for i in range(10)]),
        ("10 jpeg 2400px again", None, [f"jpg{i}.jpg" for i in range(10)]),
        ("10 png16 2400px", None, [f"png{i}.png" for i in range(10)]),
    ):
        images = {}
        if ops is None:
            ops = [{"op": "add", "record": {"type": "image", "id": f"i{n}", "x": (n % 5) * 380, "y": (n // 5) * 600,
                                            "w": 360, "h": 360, "asset": f"asset_{n}"}} for n in range(len(files))]
            for n, name in enumerate(files):
                with open(f"{img}/{name}", "rb") as f:
                    images[f"asset_{n}"] = base64.b64encode(f.read()).decode()
        case.peak()
        status, answer, ms = post("/internal/boards/question", {"ops": ops, "images": images})
        size = len(answer.get("picture", "")) if isinstance(answer, dict) else 0
        case.read(f"picture {label}", status=status, ms=ms, answer=str(answer)[:300] if status != 200 else size,
                  sent=sum(len(v) for v in images.values()))
        time.sleep(7)
        case.read(f"picture {label} +7s")


def case_picture_board():
    """A drawn board near the drawing-board size (a typical canvas's 700
    strokes) drawn to a picture as publishing draws a sample answer's."""
    case = Case("picture-board")
    dumper = Client("dump", room("mm_canvas_t2_0"))
    dumped = dumper.wait("dumped", 300)
    dumper.go()
    dumper.done()
    case.settle()
    for label in ("drawn board 700 strokes", "drawn board again"):
        case.peak()
        status, answer, ms = post("/internal/boards/question", {"board": dumped["board"], "picture": True})
        size = len(answer.get("picture", "")) if isinstance(answer, dict) else 0
        case.read(f"picture {label}", status=status, ms=ms, answer=str(answer)[:300] if status != 200 else size,
                  board=dumped["stateBytes"])
        time.sleep(7)
        case.read(f"picture {label} +7s")


def case_agent():
    case = Case("agent")
    (note_id,) = make("note", "agent_note", 1, note_content(1000, 1900))
    (quiz_id,) = make("quiz", "agent_quiz", 1, quiz_content(140, 12000))
    # First opens bootstrap their Yjs rows; the edits below find no room.
    c, _ = hold(case, [room(note_id), room(quiz_id), room(quiz_id, True)], "agent docs bootstrapped")
    leave(case, c, step="agent docs unloaded")
    for label, target, commands in (
        ("note insert 20 paragraphs", note_id, [{"type": "insert_block", "afterBlockId": "p999", "blocks": [
            {"type": "p", "id": f"agent{n}", "children": [{"text": text(500, n)}]} for n in range(20)]}]),
        ("note replace text", note_id, [{"type": "replace_text", "blockId": "p10",
                                         "expectedText": text(1900, 10), "text": text(1800, 11)}]),
        ("quiz insert question", quiz_id, [{"type": "insert_child", "parentType": "quiz", "afterNodeId": "q139",
                                           "node": quiz_content(141, 3000)["value"][0]["children"][140]}]),
    ):
        case.peak()
        status, answer, ms = post("/internal/documents/edit", {
            "actorUserId": USER, "target": {"id": target, "kind": "material"}, "room": room(target),
            "commands": commands,
            "operation": {"id": f"op_{secrets.token_hex(6)}", "requestHash": secrets.token_hex(16)},
        })
        case.read(f"agent {label}", status=status, ms=ms, answer=str(answer)[:300] if status != 200 else "ok")
        time.sleep(7)
        case.read(f"agent {label} +7s")
    (canvas_id,) = make_canvases("agent_canvas2", 1)
    client = Client("board", room(canvas_id), 7000, 10, 4_000_000)
    client.wait("built", 7200)
    client.go()
    client.done()
    case.settle()
    case.read("agent board drawn, unloaded")
    case.peak()
    status, answer, ms = post("/internal/boards/edit", {
        "actor_user_id": USER, "material_id": canvas_id,
        "operation": {"id": f"op_{secrets.token_hex(6)}", "request_hash": secrets.token_hex(16)},
        "ops": [{"op": "add", "record": {"type": "shape", "id": "agent1", "x": 100, "y": 100, "w": 120, "h": 80}}],
    })
    case.read("agent board edit", status=status, ms=ms, answer=str(answer)[:300] if status != 200 else "ok")
    case.settle()
    case.read("agent board edit unloaded")


def up():
    compose("up", "-d", "--no-build", "db", "redis", "server", "collaboration", timeout=900)
    wait_healthy()
    # The e2e users and workspaces (e2e/fixtures/seed.sql, as Playwright's
    # global setup applies it), copied beside this script on the box.
    with open(f"{W}/box/seed.sql") as f:
        psql(f.read())
    psql("UPDATE users SET plan_tier='pro', subscription_status='active' WHERE id='u_owner';"
         "UPDATE plan_limits SET storage_limit_bytes=1099511627776;")
    # A canvas made by the gateway, whose content the others copy.
    s = secrets_env()
    request = urllib.request.Request(f"{API}/api/canvases", data=json.dumps({"title": "template"}).encode(),
                                     method="POST", headers={"content-type": "application/json",
                                                             "X-E2E-Secret": s["E2E_AUTH_SECRET"],
                                                             "X-E2E-User-Id": USER})
    with urllib.request.urlopen(request, timeout=30) as response:
        canvas = json.loads(response.read())
    with open(f"{W}/runs/template.txt", "w") as f:
        f.write(canvas["id"])
    log("up", canvas["id"])


CASES = {
    "idle": case_idle, "notes": case_notes, "note-grow": case_note_grow, "cards": case_cards, "quizzes": case_quizzes,
    "canvases": case_canvases, "picture": case_picture, "picture-board": case_picture_board,
    "canvas-live": case_canvas_live, "markdown": case_markdown,
    "agent": case_agent,
}

if __name__ == "__main__":
    for name in sys.argv[1:]:
        if name == "up":
            up()
        elif name == "down":
            compose("down", "-v", "--remove-orphans")
        else:
            log("case", name)
            CASES[name]()
