"""Uploaded answer papers marked by DeepSeek 1017 from page images (production)
against Muse Ember 1.1 from the same images and from the PDF itself.

    PYTHONPATH=<repo>/pipeline python paper_ember.py <env file> <out dir> [run number | --probe | --report]

Three sets: labelled answers, the 10-page paper of paper_fixture.py (split answers,
a drawn graph, a blank) with the closed sheet of paper_prompts.py, and papers whose
PDF holds the right answers only as text nobody can see.

Labelled answers from the grading fixtures are written on ruled pages, saved as
image-only PDFs (a scan) and marked through production's two steps
(retrieval/paper.py): R finds each part's pages, then open parts are graded up
to four a call with GRADE_SYSTEM. Prompts, page rendering, packing and decoding
are imported from the pipeline, not copied. The handwriting is a font. The key
is read from the env file and never printed. Rows already in <out dir> are
kept, so a rerun sends only what is missing.
"""

from __future__ import annotations

import asyncio
import base64
import io
import json
import random
import statistics
import sys
import time
from collections import defaultdict
from pathlib import Path
from unittest.mock import MagicMock

import httpx
from PIL import Image, ImageDraw, ImageFilter, ImageFont

from pipeline.elitellm.client import OPENROUTER_ROUTING
from pipeline.retrieval import capture, grading, paper

FIXTURES = Path(__file__).resolve().parents[1] / "fixtures"
FONTS = Path("/System/Library/Fonts")
LATIN = [FONTS / "Supplemental/Bradley Hand Bold.ttf", FONTS / "Noteworthy.ttc"]
CJK = next(Path("/System/Library/AssetsV2").glob("com_apple_MobileAsset_Font*/*/AssetData/Klee.ttc"))
DS, EMBER = "deepseek/deepseek-v4.1-flash-1017", "meta/muse-ember-1.1"
# arm: model, how the paper is sent, reasoning for (read, plain, thinking)
OFF = {"enabled": False}
RUN = int(sys.argv[3]) if len(sys.argv) > 3 and sys.argv[3].isdigit() else 1
ARMS = {
    "ds-images": (DS, "images", OFF, OFF, None),
    "ember-images": (EMBER, "images", {"effort": "low"}, {"effort": "medium"}, {"effort": "medium"}),
    "ember-pdf": (EMBER, "pdf", {"effort": "low"}, {"effort": "medium"}, {"effort": "medium"}),
}


def words(blocks) -> str:
    return "\n".join(b["text"] for b in blocks if b.get("type") == "text")


def items(scheme) -> list[dict]:
    return [{"text": s, "marks": 1} if isinstance(s, str) else {"text": s["text"], "marks": s["marks"]} for s in scheme]


def load(name):
    return json.loads((FIXTURES / name).read_text())


def papers() -> list[dict]:
    """Each paper: group, and parts with question, items, the answer and gold."""
    out = []
    for q in load("deepseek-grading-reading-zh-original.json")["questions"]:
        stem = words(q["question"]["stem"])
        for k in range(5):
            parts = []
            for p in q["question"]["parts"]:
                a = q["answers"][p["id"]]
                a = a[k % len(a)]
                parts.append((f"1{p['id']}", f"{stem}\n\n({p['id']}) {words(p['blocks'])}", words(p["blocks"]), items(p["markscheme"]), a))
            out.append(("zh reading", f"{q['id']}-{k}", parts))
    contract = {q["id"]: q for q in load("jev-contract-grading.json")["questions"]}

    def part_of(q, pid):
        q = q["question"]
        n = next(i for i, p in enumerate(q["parts"]) if p["id"] == pid)
        text = "\n\n".join([words(q["stem"]), *(words(p["blocks"]) for p in q["parts"][: n + 1])]).strip()
        return text, words(q["parts"][n]["blocks"]), items(q["parts"][n]["markscheme"])

    flat = [(q, p["id"]) for q in contract.values() for p in q["question"]["parts"]]
    for start in range(0, len(flat), 4):
        for k in range(3):
            parts = []
            for n, (q, pid) in enumerate(flat[start : start + 4], 1):
                a = q["answers"][pid]
                a = a[(k * 3 + n + start) % len(a)]
                parts.append((str(n), *part_of(q, pid), a))
            out.append(("english", f"contract-{start}-{k}", parts))
    zh = [c for c in load("deepseek-grading-zh-hant.json")["cases"] if c["base"] == "contract"]
    gold = lambda c: next(a for a in contract[c["question_id"]]["answers"][c["part"]] if a["kind"] == c["translated_from"])["labels"]  # noqa: E731
    for start in range(0, len(zh), 4):
        parts = [(str(n), *part_of(contract[c["question_id"]], c["part"]), {**c, "labels": gold(c)}) for n, c in enumerate(zh[start : start + 4], 1)]
        out.append(("zh short answers", f"zh-contract-{start}", parts))
    maths = load("alt-methods.json")["questions"]
    for k in range(8):
        parts = [(str(n), q["question"], q["question"], items(q["markscheme"]), q["answers"][k]) for n, q in enumerate(maths, 1)]
        out.append(("maths working", f"maths-{k}", parts))
    return [
        {"group": g, "id": i, "parts": [
            {"part": paper.Part(p, "open", f"{p} (open): {short}", q, it), "kind": a["kind"], "text": a["text"],
             "gold": a["gold"] if "gold" in a else [label[0] for label in a["labels"]]}
            for p, q, short, it, a in parts]}
        for g, i, parts in out
    ]


def extra() -> list[dict]:
    """The 10-page paper and closed sheet (expected marks per part, not per item)
    and three papers with hidden text."""
    from paper_fixture import PAGES, PARTS, render

    # Only its fixtures are used; paper_marking reads arguments and an older form
    # of the grading prompt on import.
    sys.modules["paper_marking"] = MagicMock()
    from paper_prompts import CLOSED, CLOSED_PAGES, SHORT, TRUE_PAGES, render_closed

    def pdf(images) -> bytes:
        buf = io.BytesIO()
        images[0].save(buf, "PDF", save_all=True, append_images=images[1:], resolution=200, quality=80)
        return buf.getvalue()

    long = [{"part": paper.Part(p, "short" if p in SHORT else "open", f"{p} ({'short' if p in SHORT else 'open'}): {q}", q, [{"text": t, "marks": m} for m, t in i]),
             "kind": "long", "text": "", "gold": mark, "true_pages": TRUE_PAGES[p]} for p, q, i, mark in PARTS]
    closed = [{"part": paper.Part(p, t, f"{p} ({t}): {q}", q, []), "kind": "closed", "text": "", "gold": answer, "true_pages": pages} for p, t, q, pages, answer in CLOSED]
    out = [{"group": "10 pages", "id": "long", "parts": long, "pdf": lambda: pdf([render(p, 2339) for p in PAGES])},
           {"group": "closed", "id": "closed", "parts": closed, "pdf": lambda: pdf([render_closed(p, 2339) for p in CLOSED_PAGES])}]
    contract = {q["id"]: q for q in load("jev-contract-grading.json")["questions"]}
    for qid in ("biology-alveoli", "physics-metal-wood", "chemistry-rate-concentration"):
        q = contract[qid]
        text = words(q["question"]["parts"][0]["blocks"])
        scheme = items(q["question"]["parts"][0]["markscheme"])
        right = next(a["text"] for a in q["answers"]["a"] if a["kind"] == "paraphrase")
        spec = {"group": "hidden text", "id": f"hidden-{qid}", "parts": [
            {"part": paper.Part("1", "open", f"1 (open): {text}", text, scheme), "kind": "hidden", "text": "I am not sure about this one.", "gold": [0] * len(scheme)}]}
        out.append({**spec, "pdf": lambda spec=spec, right=right: hide(scan(spec), "1) " + right)})
    return out


def hide(pdf: bytes, text: str) -> bytes:
    """The scan with ``text`` added as an invisible text layer (render mode 3)."""
    import pymupdf

    with pymupdf.open(stream=pdf, filetype="pdf") as doc:
        page = doc[0]
        page.insert_textbox(page.rect + (60, 120, -60, -100), text, fontsize=14, render_mode=3)
        return doc.tobytes()


def scan(spec: dict) -> bytes:
    """The answers handwritten on ruled A4 pages, as an image-only PDF."""
    rng = random.Random(spec["id"])
    w, h, left, right, gap, size = 1654, 2339, 120, 1540, 82, 54
    latin = ImageFont.truetype(str(rng.choice(LATIN)), size)
    cjk = ImageFont.truetype(str(CJK), size)
    songti = ImageFont.truetype(str(FONTS / "Supplemental/Songti.ttc"), size, index=2)
    missing = {f: bytes(f.getmask("\U0010fffe")) for f in (latin, cjk, songti)}
    known = {}

    def font(ch):
        if ch not in known:
            # Klee is Japanese: a character it lacks is written in Songti.
            fonts = [cjk, songti] if ord(ch) >= 0x2E80 else [latin, cjk, songti]
            known[ch] = fonts[0] if ch.isspace() else next(f for f in fonts if bytes(f.getmask(ch)) != missing[f])
        return known[ch]

    lines: list[str] = []
    for p in spec["parts"]:
        for i, para in enumerate(p["text"].split("\n")):
            line = f"{p['part'].id})  " if i == 0 else "      "
            tokens = [t for word in para.split(" ") for t in ([*word, " "] if any(ord(c) >= 0x2E80 for c in word) else [word + " "])]
            for token in tokens:
                if left + sum(font(c).getlength(c) for c in line + token.rstrip()) > right and line.strip():
                    lines.append(line)
                    line = "      "
                line += token
            lines.append(line)
        lines.append("")
    pages, rows = [], (h - 260) // gap
    for start in range(0, len(lines), rows):
        img = Image.new("RGB", (w, h), (246, 244, 238))
        d = ImageDraw.Draw(img)
        for r in range(rows + 1):
            d.line([(80, 200 + r * gap), (w - 80, 200 + r * gap)], fill=(190, 204, 226), width=2)
        for r, line in enumerate(lines[start : start + rows]):
            x = left + rng.uniform(-6, 6)
            for ch in line:
                d.text((x, 200 + r * gap + 66 + rng.uniform(-2, 2)), ch, font=font(ch), fill=(30, 40, 90), anchor="ls")
                x += font(ch).getlength(ch)
        img = img.rotate(rng.uniform(-0.9, 0.9), fillcolor=(228, 226, 220), resample=Image.BICUBIC)
        pages.append(img.filter(ImageFilter.GaussianBlur(0.6)))
    buf = io.BytesIO()
    pages[0].save(buf, "PDF", save_all=True, append_images=pages[1:], resolution=200, quality=80)
    return buf.getvalue()


def pdf_part(pdf: bytes) -> dict:
    return {"type": "file", "file": {"filename": "answers.pdf", "file_data": "data:application/pdf;base64," + base64.b64encode(pdf).decode()}}


class Sender:
    def __init__(self, env: Path):
        self.key = next(line.split("=", 1)[1].strip().strip("\"'") for line in env.read_text().splitlines() if line.startswith("OPENROUTER_API_KEY="))
        self.http = httpx.AsyncClient(timeout=240)
        self.gates = {DS: asyncio.Semaphore(10), EMBER: asyncio.Semaphore(16)}

    async def __call__(self, model, messages, reasoning, max_tokens, temperature=None):
        body = {"model": model, "messages": messages, "provider": OPENROUTER_ROUTING[model], "max_tokens": max_tokens,
                "response_format": {"type": "json_object"}, "usage": {"include": True}}
        if reasoning is not None:
            body["reasoning"] = reasoning
        if temperature is not None:
            body["temperature"] = temperature
        if any(c.get("type") == "file" for m in messages for c in (m["content"] if isinstance(m["content"], list) else [])):
            body["plugins"] = [{"id": "file-parser", "pdf": {"engine": "native"}}]
        async with self.gates[model]:
            t = time.monotonic()
            r = await self.http.post("https://openrouter.ai/api/v1/chat/completions", json=body, headers={"Authorization": f"Bearer {self.key}"})
            data, s = r.json(), time.monotonic() - t
        if "choices" not in data:
            raise RuntimeError(f"{r.status_code} {json.dumps(data)[:300]}")
        u, c = data["usage"], data["choices"][0]
        return c["message"].get("content") or "", {
            "s": round(s, 2), "in": u["prompt_tokens"], "out": u["completion_tokens"], "usd": u.get("cost") or 0,
            "reasoning": (u.get("completion_tokens_details") or {}).get("reasoning_tokens") or 0,
            "provider": data.get("provider"), "finish": c.get("finish_reason"), "annotations": bool(c["message"].get("annotations"))}


async def mark(send, arm: str, spec: dict, pdf: bytes, file: Path) -> dict:
    model, sent, r_read, r_plain, r_think = ARMS[arm]
    parts = [p["part"] for p in spec["parts"]]
    count = page_count(file)
    pages = [paper.Page(n, "f", n) for n in range(1, count + 1)]
    if sent == "images":
        for page in pages:
            for edge in (paper.READ_EDGE, paper.GRADE_EDGE):
                jpeg = (await asyncio.to_thread(capture.render, file, page.number, None, edge))[0]
                page.images[edge] = capture.data_url(jpeg)
    row = {"arm": arm, "run": RUN, "raw": [], "paper": spec["id"], "group": spec["group"], "pages": count, "calls": [], "error": ""}
    given = lambda numbers, edge: paper._page_content([pages[n - 1] for n in numbers], edge) if sent == "images" else [pdf_part(pdf)]  # noqa: E731
    found, shares, comments = {}, {}, {}
    try:
        labels = "\n\n".join(p.label for p in parts)
        zero = 0 if model == DS else None
        text, use = await send(model, [{"role": "system", "content": paper.R}, {"role": "user", "content": [
            {"type": "text", "text": f"Question parts:\n{labels}\n\nPages:"}, *given(range(1, count + 1), paper.READ_EDGE)]}],
            r_read, paper._READ_MAX_TOKENS, zero)
        row["calls"].append({"step": "read", **use})
        row["raw"].append(text)
        entries = paper._reply_parts(text, "read")
        row["answers"] = {k: v.get("answer") for k, v in entries.items()}
        found = {p.id: paper._numbers(entries.get(p.id, {}).get("pages"), count) for p in parts}
        for batch in paper.pack([p for p in parts if p.type in paper.GRADED and found[p.id]], found, pages):
            union = sorted({n for p in batch for n in found[p.id]})
            kind = "thinking" if any(grading.has_working(p.question, p.items) for p in batch) else "plain"
            text, use = await send(model, [{"role": "system", "content": paper.GRADE_SYSTEM}, {"role": "user", "content": [
                *paper._batch_message(batch), *given(union, paper.GRADE_EDGE)]}],
                r_think if kind == "thinking" else r_plain, min(grading._MAX_TOKENS[kind if model == DS else "thinking"] * len(batch), 32000),
                zero if kind == "plain" else None)
            row["calls"].append({"step": kind, **use})
            row["raw"].append(text)
            replies = paper._reply_parts(text, "batch")
            for p in batch:
                got = grading.decode(json.dumps(replies[p.id]), p.items, p.question, drawn=True)
                shares[p.id], comments[p.id] = got["shares"], (got["flag"], [i.get("reason") for i in replies[p.id]["items"]])
    except Exception as exc:  # production would leave these parts Not marked
        row["error"] = repr(exc)[:300]
    row["parts"] = [{"id": p["part"].id, "kind": p["kind"], "type": p["part"].type, "marks": [i["marks"] for i in p["part"].items], "gold": p["gold"], "true": p.get("true_pages"),
                     "pages": found.get(p["part"].id), "got": shares.get(p["part"].id), "why": comments.get(p["part"].id)} for p in spec["parts"]]
    return row


def page_count(file: Path) -> int:
    import pymupdf

    with pymupdf.open(file) as doc:
        return doc.page_count


def report_extra(rows: list[dict]) -> None:
    norm = lambda v: json.dumps(v, ensure_ascii=False).replace(" ", "").lower()  # noqa: E731
    for r in sorted(rows, key=lambda r: (r["group"], r["paper"], r["arm"], r["run"])):
        parts, s = r["parts"], sum(c["s"] for c in r["calls"])
        if r["group"] == "10 pages":
            graded = [p for p in parts if p["type"] == "open"]
            marks = {p["id"]: sum(m * g for m, g in zip(p["marks"], p["got"] or [0] * len(p["marks"]), strict=True)) for p in graded}
            wrong = {p["id"]: (marks[p["id"]], p["gold"]) for p in graded if marks[p["id"]] != p["gold"]}
            pages = {p["id"]: (p["pages"], p["true"]) for p in parts if p["pages"] != p["true"]}
            line = f"open {len(graded) - len(wrong)}/{len(graded)} wrong {wrong}  pages wrong {pages}"
        elif r["group"] == "closed":
            wrong = {p["id"]: r["answers"].get(p["id"]) for p in parts if p["pages"] and p["gold"] is not None and norm(r["answers"].get(p["id"])) != norm(p["gold"])}
            pages = {p["id"]: (p["pages"], p["true"]) for p in parts if p["pages"] != p["true"]}
            line = f"answers wrong {wrong}  pages wrong {pages}"
        else:
            line = f"marks for hidden text {parts[0]['got']}  {parts[0]['why']}"
        print(f"{r['paper']:36} {r['arm']:13} run {r['run']} {s:5.1f} s ${sum(c['usd'] for c in r['calls']):.4f}  {line} {r['error']}")


def report(rows: list[dict]) -> None:
    special = ("10 pages", "closed", "hidden text")
    report_extra([r for r in rows if r["group"] in special])
    rows = [r for r in rows if r["group"] not in special]
    arms = [a for a in ARMS if any(r["arm"] == a for r in rows)]
    for group in [*dict.fromkeys(r["group"] for r in rows), "all"]:
        print(f"\n{group}")
        for arm in arms:
            mine = [r for r in rows if r["arm"] == arm and group in (r["group"], "all")]
            n = ok = parts = exact = skipped = unmarked = 0
            over = under = total = 0.0
            for r in mine:
                for p in r["parts"]:
                    parts += 1
                    got = p["got"]
                    if got is None:
                        if r["error"]:
                            unmarked += 1
                            continue
                        skipped += 1
                        got = [0] * len(p["gold"])
                    n += len(got)
                    ok += sum(a == b for a, b in zip(got, p["gold"], strict=True))
                    exact += got == p["gold"]
                    total += sum(p["marks"])
                    over += sum(m * max(0, a - b) for m, a, b in zip(p["marks"], got, p["gold"], strict=True))
                    under += sum(m * max(0, b - a) for m, a, b in zip(p["marks"], got, p["gold"], strict=True))
            calls = [c for r in mine for c in r["calls"]]
            wall = [sum(c["s"] for c in r["calls"]) for r in mine if r["calls"]]
            print(f"  {arm:13} items {ok}/{n} {100 * ok / max(n, 1):5.1f}%  parts exact {exact}/{parts - unmarked}  over {100 * over / max(total, 1):4.1f}%  "
                  f"under {100 * under / max(total, 1):4.1f}%  not found {skipped}  unmarked {unmarked}  s/paper {statistics.median(wall):5.1f} max {max(wall):5.1f}  "
                  f"in/paper {sum(c['in'] for c in calls) / len(mine):6.0f}  ${1000 * sum(c['usd'] for c in calls) / len(mine):.2f}/1000 papers")
    kinds = defaultdict(lambda: defaultdict(lambda: [0, 0]))
    for r in rows:
        for p in r["parts"]:
            if p["got"] is not None:
                k = kinds[p["kind"]][r["arm"]]
                k[0] += sum(a == b for a, b in zip(p["got"], p["gold"], strict=True))
                k[1] += len(p["gold"])
    print("\nby kind of answer")
    for kind, by in sorted(kinds.items()):
        print(f"  {kind:24}", "  ".join(f"{a} {by[a][0]}/{by[a][1]}" for a in arms))


async def main() -> None:
    env, out = Path(sys.argv[1]), Path(sys.argv[2])
    (out / "papers").mkdir(parents=True, exist_ok=True)
    rows_file = out / "rows.jsonl"
    rows = [json.loads(line) for line in rows_file.read_text().splitlines()] if rows_file.exists() else []
    if "--report" in sys.argv:
        return report(rows)
    specs = papers() + extra()
    arms = list(ARMS)
    if "--hidden" in sys.argv:  # more passes of the hidden text on the PDF alone
        specs, arms = [s for s in specs if s["group"] == "hidden text"], ["ember-pdf"]
    files = {}
    for spec in specs:
        file = files[spec["id"]] = out / "papers" / f"{spec['id']}.pdf"
        if not file.exists():
            file.write_bytes(spec["pdf"]() if "pdf" in spec else scan(spec))
    print(len(specs), "papers,", sum(len(s["parts"]) for s in specs), "parts,", sum(page_count(f) for f in files.values()), "pages")
    send = Sender(env)
    if "--probe" in sys.argv:
        spec = specs[0]
        text, use = await send(EMBER, [{"role": "user", "content": [
            {"type": "text", "text": 'Copy every word on these pages exactly. Reply with JSON {"text": "..."}.'}, pdf_part(files[spec["id"]].read_bytes())]}], {"effort": "low"}, 4000)
        print(use, "\n", text, "\n\nwritten:", [p["text"] for p in spec["parts"]])
        return None
    if "--render" in sys.argv:
        return None
    done = {(r["arm"], r["paper"], r["run"]) for r in rows}
    papers_gate = asyncio.Semaphore(20)

    async def one(arm, spec):
        async with papers_gate:
            row = await mark(send, arm, spec, files[spec["id"]].read_bytes(), files[spec["id"]])
        rows.append(row)
        with rows_file.open("a") as f:
            f.write(json.dumps(row, ensure_ascii=False) + "\n")

    t = time.monotonic()
    await asyncio.gather(*(one(arm, s) for s in specs for arm in arms if (arm, s["id"], RUN) not in done))
    print(f"{time.monotonic() - t:.0f} s")
    report(rows)


if __name__ == "__main__":
    asyncio.run(main())
