"""Offline tests for route selection, validated local parse handoff,
source fencing, donor reuse, provider admission and ingest retry handling.
"""

from __future__ import annotations

import base64
import hashlib
import io
import json
from pathlib import Path
from typing import Any

import pymupdf
import pytest

from pipeline.ingest import plan as ingest_plan
from pipeline.ingest import worker
from pipeline.parse import parser_client


def test_an_audio_job_polling_its_task_is_not_a_first_claim():
    """Its credits were checked before it submitted; a poll claim, whose
    attempt the re-pend handed back, must not refuse it mid-task."""
    job = {"attempts": 1, "provider_waits": 0}

    assert worker._first_claim(job, {})
    assert not worker._first_claim(job, {"filetrans": {"taskId": "task-1"}})


def test_source_refresh_publishes_only_its_ready_event(monkeypatch):
    events: list[str] = []
    monkeypatch.setattr(
        worker.progress,
        "publish",
        lambda *_args, status="processing", **_kwargs: events.append(status),
    )
    job = {"id": "job_1", "payload": {"fileId": "f_1", "sourceRefresh": True}}
    token = worker.db.bind_source_refresh(job)
    try:
        worker._publish_progress(
            worker.db.Scope("ws_1"), "f_1", "parsing", 15, status="processing"
        )
        worker._publish_progress(worker.db.Scope("ws_1"), "f_1", "indexing", 55)
        worker._publish_progress(
            worker.db.Scope("ws_1"), "f_1", "failed", 100, status="failed"
        )
        worker._publish_progress(
            worker.db.Scope("ws_1"), "f_1", "done", 100, status="ready"
        )
    finally:
        worker.db.reset_source_refresh(token)
    worker._publish_progress(
        worker.db.Scope("ws_1"), "f_1", "parsing", 15, status="processing"
    )

    assert events == ["ready", "processing"]


@pytest.mark.parametrize("stopped", [False, True])
def test_heartbeat_cancels_work_when_the_exact_claim_is_gone(monkeypatch, stopped):
    """A heartbeat stopped for a conversion's hand-over reads the job the
    gateway finished as no claim, and leaves the worker alone."""
    cancelled: list[str] = []
    heartbeats: list[tuple[str, int, int]] = []

    class Connection:
        def __enter__(self):
            return self

        def __exit__(self, *_args):
            return False

        def cursor(self):
            return self

        def commit(self):
            return None

    class StopAfterOneHeartbeat:
        def wait(self, _timeout):
            return False

        def is_set(self):
            return stopped

    monkeypatch.setattr(worker.db, "connect", Connection)

    def heartbeat(_cur, job_id, lease_s, attempt):
        heartbeats.append((job_id, lease_s, attempt))
        return False

    monkeypatch.setattr(worker.db, "heartbeat_job", heartbeat)

    worker._heartbeat_loop(
        "job_1",
        180,
        2,
        StopAfterOneHeartbeat(),
        lambda: cancelled.append("cancel"),
    )

    assert heartbeats == [("job_1", 180, 2)]
    assert cancelled == ([] if stopped else ["cancel"])


@pytest.mark.parametrize(
    ("source", "accounts", "expected"),
    [
        (
            None,
            [
                ("u_actor", None, None, None),
                ("u_owner", None, None, None),
            ],
            ("failed", "lifecycle", "source_deleted", "source deleted"),
        ),
        (
            ("ws_1", "u_owner", 2, "etag-b"),
            [
                ("u_actor", None, None, None),
                ("u_owner", None, None, None),
            ],
            (
                "superseded",
                "superseded",
                "source_superseded",
                "superseded by newer source revision",
            ),
        ),
        (
            ("ws_1", "u_owner", 1, "etag-a"),
            [
                ("u_actor", None, None, None),
                ("u_owner", None, None, object()),
            ],
            (
                "failed",
                "lifecycle",
                "account_deletion",
                "account deletion requested",
            ),
        ),
    ],
    ids=["file-deleted", "source-replaced", "owner-deleting"],
)
def test_heartbeat_closes_a_skipped_lifecycle_claim(source, accounts, expected):
    payload = {
        "actorUserId": "u_actor",
        "fileId": "f_1",
        "sourceETag": "etag-a",
        "sourceRevision": 1,
        "workspaceId": "ws_1",
    }

    class Cursor:
        rowcount = 1

        def __init__(self):
            self.calls: list[tuple[str, tuple]] = []
            self.result = None

        def execute(self, query, params):
            statement = " ".join(query.split())
            self.calls.append((statement, params))
            if "SELECT type, payload FROM jobs" in statement:
                self.result = ("ingest", payload)
            elif "FROM workspaces WHERE id=" in statement:
                self.result = ("u_owner",)
            elif statement.startswith("SELECT user_id FROM files"):
                # The payer read: the source's uploader, when it exists.
                self.result = source and (source[1],)
            elif "FROM files WHERE id=" in statement:
                self.result = source
            elif "FROM users" in statement:
                self.result = accounts
            elif "FROM workspace_members" in statement:
                self.result = ("editor",)
            elif "cancel_pipeline_jobs" in statement:
                self.result = (1,)
            else:
                self.result = None
            return self

        def fetchone(self):
            return self.result

        def fetchall(self):
            return self.result

    cur = Cursor()

    assert not worker.db.heartbeat_job(cur, "job_1", 180, 1)
    cancellation = next(
        params for query, params in cur.calls if "cancel_pipeline_jobs" in query
    )
    assert cancellation == ("job_1", *expected)
    assert any("DELETE FROM rag_contents" in query for query, _params in cur.calls)
    assert not any("UPDATE jobs SET locked_at" in query for query, _params in cur.calls)


@pytest.fixture
def parse_stub(monkeypatch):
    """Stand in for artifact extraction and chunking; record both calls."""
    state: dict[str, Any] = {
        "descriptor": None,
        "chunked": None,
        "page_pdf": None,
    }
    content_list = [
        {"type": "text", "text": "Photosynthesis", "page_idx": 0, "text_level": 1},
        {"type": "image", "img_path": "images/fig.png", "page_idx": 0},
    ]

    def _extract(
        artifact,
        raw_dir: Path,
        *,
        route: str,
        office: bool,
    ):
        state["descriptor"] = artifact
        state["route"] = route
        state["office"] = office
        raw_dir.mkdir(parents=True, exist_ok=True)
        return content_list

    def _chunk(items, raw_dir, source_pdf):
        state["chunked"] = [dict(item) for item in items]
        state["raw_dir"] = raw_dir
        state["page_pdf"] = (
            raw_dir / "preview.pdf"
            if (raw_dir / "preview.pdf").is_file()
            else source_pdf
        )
        return ["chunk"]

    monkeypatch.setattr(worker.parser_client, "extract_artifact", _extract)
    monkeypatch.setattr(worker, "_page_chunks", _chunk)
    monkeypatch.setattr(worker, "_record_caption_blob", lambda *a, **k: None)
    monkeypatch.setattr(worker, "_touch_or_upsert_artifact", lambda **k: None)
    monkeypatch.setattr(worker.progress, "publish", lambda *_a, **_k: None)
    return state


def _plan(
    route: str = ingest_plan.DOCUMENT_PARSE,
    *,
    format_name: str = "pdf",
    office: bool = False,
    parser_route: str | None = None,
) -> ingest_plan.ProcessingPlan:
    if parser_route is None:
        parser_route = "fast" if route == ingest_plan.DOCUMENT_PARSE else ""
    return ingest_plan.ProcessingPlan(
        version=2,
        format=format_name,
        route=route,
        parser_route=parser_route,
        caption_mode="standalone" if route == ingest_plan.IMAGE_CAPTION else "none",
        office=office,
        stages=(),
        resources=(),
    )


def test_donor_key_survives_a_release(monkeypatch):
    monkeypatch.setattr(worker.cfg, "release_sha", "a" * 40)
    before = worker._pipeline_identity(_plan())
    monkeypatch.setattr(worker.cfg, "release_sha", "b" * 40)
    assert worker._pipeline_identity(_plan()) == before


async def _run():
    return await worker._chunks_for(
        payload={
            "blobPath": "sources/blob_1.pdf",
            "parseArtifact": _artifact(),
        },
        name="lecture.pdf",
        processing_plan=_plan(),
        local_path="/shared/sources/source-1",
        source_key="sources/source-1",
        scope=worker.db.Scope("ws_1"),
        file_id="f_1",
        source_sha256="aa" * 32,
    )


def _ingest_payload(**overrides):
    payload = {
        "fileId": "f_1",
        "workspaceId": "ws_1",
        "blobPath": "sources/blob_1.pdf",
        "kind": "pdf",
        "parseMode": "fast",
        "processingPlan": {
            "version": 2,
            "format": "pdf",
            "route": "document_parse",
            "parserRoute": "fast",
            "captionMode": "none",
            "office": False,
            "stages": [
                "fetch_source",
                "parse_document",
                "chunk",
                "index",
                "generate_derivatives",
            ],
            "resources": [
                "object_storage_read",
                "embedding_model",
                "ingest_model",
                "document_parser",
                "shared_parse_spool",
            ],
        },
        "actorUserId": "u_1",
        "reservationId": "cr_1",
        "ingestProviderSlug": "deepseek",
        "ingestModelSlug": "ingest",
        "ingestModelVersion": 1,
        "captioningProviderSlug": "zai",
        "captioningModelSlug": "vision",
        "captioningModelVersion": 1,
        "sourceRevision": 1,
        "sourceETag": "etag-a",
        "parseArtifact": _artifact(),
        "parseJobId": "job_parse",
        "resourceRates": {
            "digital_parse_page": {
                "version": 2,
                "unit": "page",
                "creditMicrosPerUnit": 1_000_000,
            },
            "vlm_ingest_page": {
                "version": 2,
                "unit": "page",
                "creditMicrosPerUnit": 1_000_000,
            },
        },
    }
    payload.update(overrides)
    return payload


def _artifact() -> dict:
    fingerprint = "a" * 64
    return {
        "key": f"artifacts/{fingerprint}.zip",
        "size": 1024,
        "sha256": "b" * 64,
        "fingerprint": fingerprint,
        "version": parser_client.parser_version(parser_client.ROUTE_FAST),
    }


class _Conn:
    def execute(self, query, params):
        assert query.startswith("UPDATE files SET ever_parsed_successfully=true")

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        return False

    def cursor(self):
        return self

    def commit(self):
        return None


def test_parse_handoff_atomically_enqueues_an_immutable_ingest_continuation(
    monkeypatch,
):
    events: list[tuple] = []
    payload = _ingest_payload()
    payload.pop("parseArtifact")
    payload.pop("parseJobId")
    payload["localSource"] = {
        "key": "sources/source-1",
        "sha256": "aa" * 32,
    }
    artifact = _artifact()
    monkeypatch.setattr(worker.db, "connect", lambda: _Conn())
    monkeypatch.setattr(worker, "_lost_claim", lambda *_a: False)
    monkeypatch.setattr(worker.db, "ingest_accounts_active", lambda *_a: True)
    monkeypatch.setattr(
        worker.db,
        "require_current_file_source",
        lambda *_a: events.append(("source",)),
    )
    monkeypatch.setattr(
        worker.db,
        "enqueue_job",
        lambda _cur, job_id, job_type, queued: events.append(
            ("enqueue", job_id, job_type, queued)
        ),
    )
    monkeypatch.setattr(
        worker.db,
        "set_job",
        lambda _cur, job_id, status: events.append(("set", job_id, status)),
    )
    monkeypatch.setattr(worker.obs, "take_parse_usage", worker.obs.ParseUsage)

    assert worker._handoff_parsed_artifact(
        job={"id": "job_parse", "attempts": 1},
        payload=payload,
        file_id="f_1",
        workspace_id="ws_1",
        artifact=artifact,
    )

    enqueue = next(event for event in events if event[0] == "enqueue")
    assert enqueue[1:3] == ("job_parse_ingest", "ingest")
    assert enqueue[3]["parseArtifact"] == artifact
    assert enqueue[3]["parseJobId"] == "job_parse"
    assert "parseArtifact" not in payload
    assert events[-1] == ("set", "job_parse", "done")


def test_a_refresh_of_a_parsed_file_records_its_pages_without_the_page_fee(
    monkeypatch,
):
    recorded: list[dict] = []
    monkeypatch.setattr(worker.db, "record_job_parse_metrics", lambda *_a, **_k: None)
    monkeypatch.setattr(
        worker.db, "record_usage_event", lambda _cur, **event: recorded.append(event)
    )
    upload = _ingest_payload()
    refresh = _ingest_payload(sourceRefresh=True, parseFee=False)
    first_parse = _ingest_payload(sourceRefresh=True, parseFee=True)
    # An export-only file's reprocess: a plain parse at platform cost.
    reprocess = _ingest_payload(paidBy="system")
    # Retry processing of a partial file that parsed before (parts design Q6).
    retry = _ingest_payload(parseFee=False)
    token = worker._resource_rates.set(upload["resourceRates"])
    try:
        for payload in (upload, refresh, first_parse, reprocess, retry):
            worker._record_parse_usage_tx(
                None,
                usage=worker.obs.ParseUsage(pages=3),
                file_id="f_1",
                workspace_id="ws_1",
                actor_user_id="u_1",
                reservation_id="cr_1",
                job_id="job_parse",
                attempt=1,
                outcome="succeeded",
                charged=worker._parse_fee(payload),
            )
    finally:
        worker._resource_rates.reset(token)

    assert [event["parse_pages"] for event in recorded] == [3, 3, 3, 3, 3]
    assert [event["credit_micros"] for event in recorded] == [
        3_000_000,
        0,
        3_000_000,
        0,
        0,
    ]


def test_invalid_artifact_returns_to_parse_only_once(monkeypatch):
    events: list[tuple] = []
    payload = _ingest_payload()
    monkeypatch.setattr(worker.db, "connect", lambda: _Conn())
    monkeypatch.setattr(worker, "_lost_claim", lambda *_a: False)
    monkeypatch.setattr(worker.db, "require_current_file_source", lambda *_a: None)
    monkeypatch.setattr(worker.db, "set_file_status", lambda *_a: None)
    monkeypatch.setattr(
        worker.db,
        "enqueue_job",
        lambda _cur, job_id, job_type, queued: events.append(
            (job_id, job_type, queued)
        ),
    )
    monkeypatch.setattr(worker.db, "set_job", lambda *_a: None)
    monkeypatch.setattr(worker.db, "ingest_accounts_active", lambda *_a: True)

    assert worker._handoff_for_artifact_repair(
        job={"id": "job_ingest", "attempts": 1},
        payload=payload,
        file_id="f_1",
    )

    job_id, job_type, queued = events[0]
    assert (job_id, job_type) == ("job_ingest_parse", "parse")
    assert "parseArtifact" not in queued
    assert queued["artifactRepairAttempts"] == 1


def test_reaped_superseded_final_attempt_only_runs_best_effort_cleanup(monkeypatch):
    cleaned: list[dict] = []
    published: list[tuple] = []
    monkeypatch.setattr(
        worker,
        "_cleanup_payload_source",
        lambda payload: cleaned.append(payload),
    )
    monkeypatch.setattr(
        worker.progress,
        "publish",
        lambda *args, **kwargs: published.append((args, kwargs)),
    )

    worker._announce_reclaimed(
        {
            "id": "job_old_source",
            "type": "ingest",
            "attempts": 3,
            "outcome": "failed",
            "file_failed": False,
            "payload": _ingest_payload(reservationId="cr_old_source"),
        }
    )

    assert cleaned == [_ingest_payload(reservationId="cr_old_source")]
    assert published == []


def test_finished_continuation_deletes_a_bundle_no_other_job_names(
    tmp_path: Path, monkeypatch
):
    monkeypatch.setattr(worker.cfg, "parse_shared_dir", str(tmp_path))
    fingerprint = "a" * 64
    key = f"artifacts/{fingerprint}.zip"
    bundle = tmp_path / key
    bundle.parent.mkdir(parents=True)
    bundle.write_bytes(b"bundle")
    payload = {"parseArtifact": {"key": key, "fingerprint": fingerprint}}
    active = {key}
    monkeypatch.setattr(worker.db, "connect", lambda: _Conn())
    monkeypatch.setattr(worker.db, "active_local_spool_keys", lambda _cur: active)

    # A concurrent job for identical bytes still names the same bundle.
    worker._release_parse_artifact(payload)
    assert bundle.exists()

    active.clear()
    worker._release_parse_artifact(payload)
    assert not bundle.exists()


def test_optional_cache_registration_drops_a_row_for_a_reaped_object(monkeypatch):
    events: list[tuple] = []
    monkeypatch.setattr(worker.db, "connect", lambda: _Conn())
    monkeypatch.setattr(
        worker.db,
        "upsert_artifact_cache",
        lambda _cur, **values: events.append(("upsert", values)),
    )
    monkeypatch.setattr(
        worker.db,
        "drop_artifact_cache",
        lambda _cur, key: events.append(("drop", key)),
    )
    monkeypatch.setattr(worker.blobstore, "object_info", lambda _key: None)

    assert not worker._touch_or_upsert_artifact(
        object_path="derived-text/source/image-v1.json",
        kind="derived_text",
        source_sha256="aa" * 32,
    )
    assert [event[0] for event in events] == ["upsert", "drop"]


async def test_the_processing_plan_selects_the_route(parse_stub):
    await _run()

    assert parse_stub["route"] == parser_client.ROUTE_FAST


async def test_the_card_thumbnail_takes_the_page_image_extraction_wrote(
    parse_stub, monkeypatch
):
    """The bundle is copied once, for extraction; its page image is read from
    there rather than from another copy."""
    extract = worker.parser_client.extract_artifact

    def with_page(artifact, raw_dir, **kwargs):
        blocks = extract(artifact, raw_dir, **kwargs)
        (raw_dir / parser_client.PAGE_IMAGE).write_bytes(b"\x89PNG page")
        return blocks

    monkeypatch.setattr(worker.parser_client, "extract_artifact", with_page)

    _chunks, _unread, page = await _run()

    assert page == b"\x89PNG page"


@pytest.mark.parametrize("parser_route", ["accurate", "advanced", "bogus"])
async def test_unknown_contract_parser_routes_fail(parse_stub, parser_route):
    from pipeline.jobs import TerminalError

    with pytest.raises(TerminalError, match="unknown parse mode"):
        await worker._chunks_for(
            payload={"blobPath": "sources/blob_1.pdf", "parseArtifact": _artifact()},
            name="lecture.pdf",
            processing_plan=_plan(parser_route=parser_route),
            local_path="/shared/sources/source-1",
            source_key="sources/source-1",
            scope=worker.db.Scope("ws_1"),
            file_id="f_1",
            source_sha256="aa" * 32,
        )

    assert parse_stub["descriptor"] is None


async def test_a_missing_model_config_fails_the_job_without_retry(monkeypatch):
    from pipeline import registry
    from pipeline.jobs import TerminalError

    async def _pin(_ws):
        raise registry.RegistryError("model config not found: x v1")

    monkeypatch.setattr(worker, "_workspace_embedding_spec", _pin)

    with pytest.raises(TerminalError, match="model pins could not be resolved"):
        await worker.process_ingest_job(
            {
                "id": "job_1",
                "attempts": 1,
                "payload": _ingest_payload(),
            }
        )


async def test_a_database_blip_while_reading_pins_is_not_terminal(monkeypatch):
    import psycopg

    from pipeline.jobs import is_retryable

    async def _pin(_ws):
        raise psycopg.OperationalError("connection timed out")

    monkeypatch.setattr(worker, "_workspace_embedding_spec", _pin)

    with pytest.raises(psycopg.OperationalError, match="connection timed out"):
        await worker.process_ingest_job(
            {
                "id": "job_1",
                "attempts": 1,
                "payload": _ingest_payload(),
            }
        )
    assert is_retryable(psycopg.OperationalError("connection timed out"))


async def test_a_missing_actor_fails_the_file_without_retry(monkeypatch):
    """A job with no actorUserId must fail closed, not raise into the retry path."""
    failed: list[tuple] = []

    async def _pin(_ws):
        return object()

    monkeypatch.setattr(worker, "_workspace_embedding_spec", _pin)
    monkeypatch.setattr(
        worker.registry, "pins_from_payload", lambda *_a, **_k: object()
    )
    monkeypatch.setattr(worker.registry, "set_job_pins", lambda *_a, **_k: None)
    monkeypatch.setattr(worker, "_file_exists", lambda *_a, **_k: True)
    monkeypatch.setattr(worker, "_read_name", lambda *_a, **_k: "notes.pdf")
    monkeypatch.setattr(worker, "_finish_fail", lambda *a, **k: failed.append((a, k)))
    monkeypatch.setattr(worker.progress, "publish", lambda *_a, **_k: None)

    from pipeline.jobs import TerminalError

    with pytest.raises(TerminalError, match="actorUserId"):
        await worker.process_ingest_job(
            {
                "id": "job_1",
                "attempts": 1,
                "payload": _ingest_payload(actorUserId=""),
            }
        )

    assert failed == []


async def test_admission_refusal_passes_the_full_source_identity(monkeypatch):
    failed: list[dict] = []
    payload = _ingest_payload()
    monkeypatch.setattr(worker, "_file_exists", lambda *_a: True)
    monkeypatch.setattr(worker, "_read_name", lambda *_a: "notes.txt")
    monkeypatch.setattr(worker, "_require_current_source", lambda *_a: None)
    monkeypatch.setattr(worker, "_account_allows_ingest", lambda *_a: False)
    monkeypatch.setattr(
        worker, "_finish_fail", lambda **values: failed.append(values) or True
    )
    events: list[dict] = []
    monkeypatch.setattr(worker.db, "source_refresh_for", lambda _f: None)
    monkeypatch.setattr(
        worker.progress, "publish", lambda *_a, **kwargs: events.append(kwargs)
    )

    await worker._process_ingest_job(
        {"id": "job_refused", "type": "ingest", "attempts": 1},
        payload,
        "f_1",
        worker.db.Scope("ws_1"),
        "txt",
        _plan(ingest_plan.RAW_TEXT, format_name="txt"),
    )

    assert failed == [
        {
            "file_id": "f_1",
            "job_id": "job_refused",
            "error": "notes.txt: ingest refused because the account is locked or over quota.",
            "attempt": 1,
            "reservation_id": "cr_1",
            "source_revision": 1,
            "source_etag": "etag-a",
            "actor_user_id": "u_1",
            "workspace_id": "ws_1",
            "error_category": "accounting",
            "error_code": "ingest_admission_refused",
        }
    ]
    # Its event carries the indexed _finish_fail wrote.
    assert events[-1]["status"] == "failed" and events[-1]["indexed"] is True


async def test_lost_claim_does_not_publish_a_stale_terminal_progress(monkeypatch):
    events: list[tuple] = []
    payload = _ingest_payload()
    monkeypatch.setattr(worker, "_file_exists", lambda *_a: True)
    monkeypatch.setattr(worker, "_read_name", lambda *_a: "notes.pdf")
    monkeypatch.setattr(worker, "_require_current_source", lambda *_a: None)
    monkeypatch.setattr(worker, "_account_allows_ingest", lambda *_a: True)
    monkeypatch.setattr(worker, "_finish_ok", lambda *_a, **_k: False)
    monkeypatch.setattr(
        worker.progress,
        "publish",
        lambda *args, **kwargs: events.append((args, kwargs)),
    )

    await worker._process_ingest_job(
        {"id": "job_lost", "attempts": 1},
        payload,
        "f_1",
        worker.db.Scope("ws_1"),
        "pdf",
        _plan(ingest_plan.STORE_ONLY),
    )

    assert all(args[2] != "done" for args, _kwargs in events)


@pytest.mark.parametrize(
    ("code", "published"),
    (("office_rebase_refused", False), ("terminalerror", True)),
)
def test_a_refused_office_rebase_publishes_no_failed_progress(
    monkeypatch, code, published
):
    events: list[tuple] = []
    monkeypatch.setattr(worker, "_read_name", lambda *_a: "report.docx")
    monkeypatch.setattr(worker, "_finish_fail", lambda **_k: True)
    monkeypatch.setattr(
        worker.progress, "publish", lambda *args, **kwargs: events.append(args)
    )

    worker._notify_ingest_terminal(
        "f_1",
        "ws_1",
        "job_1",
        "source publication gateway returned 422: refused",
        1,
        _ingest_payload(),
        "source_refresh",
        code,
    )

    assert [args[2] for args in events] == (["failed"] if published else [])


@pytest.mark.parametrize("indexed", [True, False])
def test_failed_file_events_carry_the_written_indexed(monkeypatch, indexed):
    """A failed retry whose previous index still serves stays indexed, and its
    terminal event says so, from the worker and from the lease reaper."""
    events: list[dict] = []
    monkeypatch.setattr(worker, "_read_name", lambda *_a: "report.pdf")
    monkeypatch.setattr(worker, "_finish_fail", lambda **_k: indexed)
    monkeypatch.setattr(worker, "_cleanup_payload_source", lambda _p: None)
    monkeypatch.setattr(worker.db, "source_refresh_for", lambda _f: None)
    monkeypatch.setattr(
        worker.progress, "publish", lambda *_a, **kwargs: events.append(kwargs)
    )

    worker._notify_ingest_terminal(
        "f_1", "ws_1", "job_1", "parse failed", 1, _ingest_payload()
    )
    worker._announce_reclaimed(
        {
            "id": "job_2",
            "type": "ingest",
            "attempts": 2,
            "outcome": "failed",
            "file_failed": True,
            "file_indexed": indexed,
            "payload": _ingest_payload(),
        }
    )

    assert [(e["status"], e["indexed"]) for e in events] == [("failed", indexed)] * 2


def test_a_file_over_a_limit_publishes_a_ready_unindexed_event(monkeypatch):
    events: list[tuple] = []
    monkeypatch.setattr(worker, "_read_name", lambda *_a: "big.csv")
    monkeypatch.setattr(worker, "_finish_fail", lambda **_k: True)
    monkeypatch.setattr(worker.db, "source_refresh_for", lambda _f: None)
    monkeypatch.setattr(
        worker.progress,
        "publish",
        lambda *args, **kwargs: events.append((args[2], kwargs)),
    )

    worker._notify_ingest_terminal(
        "f_1",
        "ws_1",
        "job_1",
        "delimited table exceeds the column limit",
        1,
        _ingest_payload(),
        "input",
        "tabular_column_limit",
        "tabular_column_limit",
    )

    assert events == [("done", {"status": "ready", "indexed": False})]


async def test_parsed_document_continuation_rechecks_account_lifecycle(monkeypatch):
    class ReachedPostProcessing(RuntimeError):
        pass

    async def _pin(_workspace_id):
        return {
            "embedding_dim": 2560,
            "embedding_provider_slug": "deepinfra",
            "embedding_model_slug": "Qwen/Qwen3-Embedding-4B",
            "embedding_model_version": 1,
        }

    async def _chunks(**_values):
        raise ReachedPostProcessing

    async def _no_donor(**_values):
        return None

    monkeypatch.setattr(worker, "_file_exists", lambda *_a: True)
    monkeypatch.setattr(worker, "_read_name", lambda *_a: "notes.pdf")
    monkeypatch.setattr(worker, "_require_current_source", lambda *_a: None)
    admission_checks: list[tuple] = []
    monkeypatch.setattr(
        worker,
        "_account_allows_ingest",
        lambda *args: admission_checks.append(args) or True,
    )
    monkeypatch.setattr(worker, "_record_source_sha", lambda *_a: None)
    monkeypatch.setattr(worker.store, "workspace_embedding_pin", _pin)
    monkeypatch.setattr(worker.store, "find_ready_donor", _no_donor)
    monkeypatch.setattr(
        worker,
        "_acquire_local_source",
        lambda *_a: (
            "/shared/sources/source-1",
            "sources/source-1",
            "aa" * 32,
            lambda: None,
        ),
    )
    monkeypatch.setattr(worker, "_chunks_for", _chunks)
    monkeypatch.setattr(worker.progress, "publish", lambda *_a, **_k: None)

    with pytest.raises(ReachedPostProcessing):
        await worker._process_ingest_job(
            {"id": "job_ingest", "type": "ingest", "attempts": 1},
            _ingest_payload(),
            "f_1",
            worker.db.Scope("ws_1"),
            "pdf",
            _plan(),
        )

    # A parse continuation was admitted at its parse claim: both rechecks are
    # lifecycle and storage only, never credits.
    assert admission_checks == [
        ("f_1", _ingest_payload(), False),
        ("f_1", _ingest_payload(), False),
    ]


async def test_text_sources_never_reach_the_parse_service(parse_stub, monkeypatch):
    monkeypatch.setattr(worker, "_read_text", lambda _p: "# Notes")
    monkeypatch.setattr(worker, "chunk_markdown", lambda text: [text])

    chunks, unread, page = await worker._chunks_for(
        payload={"blobPath": "sources/notes.md"},
        name="notes.md",
        processing_plan=_plan(ingest_plan.RAW_TEXT, format_name="md"),
        local_path="/shared/sources/source-1",
        source_key="sources/source-1",
        scope=worker.db.Scope("ws_1"),
        file_id="f_1",
        source_sha256="aa" * 32,
    )

    assert chunks == ["# Notes"] and unread == [] and page is None
    assert parse_stub["descriptor"] is None
    assert parse_stub["chunked"] is None


async def test_json_sources_are_ingested_as_text(parse_stub, monkeypatch):
    monkeypatch.setattr(worker, "_read_text", lambda _p: '{"topic": "osmosis"}')
    monkeypatch.setattr(worker, "chunk_markdown", lambda text: [text])

    chunks, _unread, _page = await worker._chunks_for(
        payload={"blobPath": "sources/data.json"},
        name="data.json",
        processing_plan=_plan(ingest_plan.RAW_TEXT, format_name="json"),
        local_path="/shared/sources/source-1",
        source_key="sources/source-1",
        scope=worker.db.Scope("ws_1"),
        file_id="f_1",
        source_sha256="aa" * 32,
    )

    assert chunks == ['{"topic": "osmosis"}']
    assert parse_stub["descriptor"] is None
    assert parse_stub["chunked"] is None


async def test_a_table_over_the_token_cap_is_refused_before_chunking(
    parse_stub, monkeypatch, tmp_path
):
    """The cap is checked while the rows are projected, so a table over it
    never reaches the chunker and never spends on embeddings."""
    source = tmp_path / "scores.csv"
    source.write_text("Student,Score\n" + "Ada,98\n" * 50, encoding="utf-8")
    monkeypatch.setattr(worker.source_text, "_TABULAR_MAX_TOKENS", 100)
    chunked: list[str] = []
    monkeypatch.setattr(worker, "chunk_markdown", chunked.append)

    with pytest.raises(worker.InputLimitError) as error:
        await worker._chunks_for(
            payload={"blobPath": "sources/scores.csv"},
            name="scores.csv",
            processing_plan=_plan(ingest_plan.DELIMITED_TEXT, format_name="csv"),
            local_path=str(source),
            source_key="sources/source-1",
            scope=worker.db.Scope("ws_1"),
            file_id="f_1",
            source_sha256="aa" * 32,
        )

    assert error.value.code == "tabular_text_limit"
    assert chunked == []


async def test_a_table_chunks_without_overlap(parse_stub, monkeypatch, tmp_path):
    """Each row carries its own headers, so the delimited route never repeats
    a row in the next chunk, whatever overlap prose uses."""
    monkeypatch.setattr(worker.cfg, "chunk_tokens", 400)
    monkeypatch.setattr(worker.cfg, "chunk_overlap_tokens", 50)
    source = tmp_path / "grades.csv"
    source.write_text(
        "Student,Course,Teacher,Grade\n"
        + "".join(
            f"Student {n},Biology {n % 7},Teacher {n % 5},{n % 100}\n"
            for n in range(500)
        ),
        encoding="utf-8",
    )

    chunks, _unread, _page = await worker._chunks_for(
        payload={"blobPath": "sources/grades.csv"},
        name="grades.csv",
        processing_plan=_plan(ingest_plan.DELIMITED_TEXT, format_name="csv"),
        local_path=str(source),
        source_key="sources/source-1",
        scope=worker.db.Scope("ws_1"),
        file_id="f_1",
        source_sha256="aa" * 32,
    )

    text = worker.source_text.tabular_text(str(source), source.name)
    rows = [block for chunk in chunks for block in chunk.text.split("\n\n")]
    assert rows == text.split("\n\n")
    assert len(chunks) == len(worker.chunk_markdown(text, overlap_tokens=0))


async def test_pdf_chunking_reads_the_spooled_source(parse_stub):
    """The heading and confidence passes measure the PDF the parser saw."""
    await _run()

    assert parse_stub["chunked"][1]["img_path"] == "images/fig.png"
    assert parse_stub["page_pdf"] == Path("/shared/sources/source-1")


def _bundle_dir(
    tmp_path: Path, *, furniture=("Running header",), **files: bytes
) -> Path:
    raw_dir = tmp_path / "bundle"
    raw_dir.mkdir()
    (raw_dir / "refinement.json").write_text(json.dumps({"furniture": list(furniture)}))
    for name, body in files.items():
        (raw_dir / name).write_bytes(body)
    return raw_dir


def _page_pdf(tmp_path: Path, name: str, text: str) -> Path:
    document = pymupdf.open()
    document.new_page().insert_text((50, 50), text)
    path = tmp_path / name
    document.save(path)
    return path


def test_page_chunks_apply_the_bundle_furniture_and_prefer_the_repaired_pdf(
    tmp_path, monkeypatch
):
    """The parser froze the furniture before table recovery; the worker must
    not infer it again. When font repair changed the bytes, ``parsed.pdf`` is
    the page model, ahead of an Office preview and the spooled source."""
    seen: dict[str, Path] = {}

    def _evidence(pdf, blocks, *, indices):
        assert not indices
        seen["evidence"] = pdf
        return {"page_texts": ["Body text."], "visible_headings": []}

    monkeypatch.setattr(worker.decode, "page_evidence", _evidence)
    content_list = [
        {"type": "text", "text": "Running header", "page_idx": 0},
        {"type": "text", "text": "Body text.", "page_idx": 0},
    ]
    parsed = _page_pdf(tmp_path, "parsed.pdf", "Body text.")
    raw_dir = _bundle_dir(tmp_path, **{"parsed.pdf": parsed.read_bytes()})

    chunks = worker._page_chunks(content_list, raw_dir, Path("/shared/sources/missing"))

    assert [c.text for c in chunks] == ["Body text."]
    assert seen["evidence"] == raw_dir / "parsed.pdf"
    (raw_dir / "parsed.pdf").unlink()
    source = _page_pdf(tmp_path, "source.pdf", "Body text.")
    worker._page_chunks(content_list, raw_dir, source)
    assert seen["evidence"] == source
    with pytest.raises(worker.RetryableError):
        worker._page_chunks(content_list, raw_dir, Path("/shared/sources/missing"))


def test_office_heading_proof_survives_an_earlier_scan_read(tmp_path):
    evidence = {
        "page_texts": ["", "Matrices and Determinants"],
        "visible_headings": [0],
    }
    raw_dir = _bundle_dir(
        tmp_path,
        **{
            "refinement.json": json.dumps(
                {"furniture": [], "page_evidence": evidence}
            ).encode()
        },
    )
    blocks = [
        {
            "type": "text",
            "text": "Image only slide",
            "page_idx": 0,
            "bbox": [0, 0, 1000, 1000],
            "_recovery": worker.VLM_RECOVERY,
        },
        {
            "type": "text",
            "text": "Matrices and Determinants",
            "page_idx": 1,
            "bbox": [50, 110, 680, 170],
            "text_level": 1,
        },
    ]
    chunks = worker._page_chunks(blocks, raw_dir, tmp_path / "slides.pptx")
    assert [(c.text, c.page_start) for c in chunks] == [
        ("Image only slide", 1),
        ("Matrices and Determinants", 2),
    ]
    assert chunks[1].regions[0].bbox == blocks[1]["bbox"]


def test_page_chunks_refuse_a_bundle_without_the_frozen_furniture(tmp_path):
    raw_dir = tmp_path / "bundle"
    raw_dir.mkdir()
    with pytest.raises(worker.TerminalError):
        worker._page_chunks([], raw_dir, _page_pdf(tmp_path, "s.pdf", "x"))
    (raw_dir / "refinement.json").write_text(json.dumps({"furniture": "not-a-list"}))
    with pytest.raises(worker.TerminalError):
        worker._page_chunks([], raw_dir, _page_pdf(tmp_path, "s2.pdf", "x"))


@pytest.mark.parametrize("format_name", ["docx", "pptx", "xlsx"])
async def test_office_routes_use_the_structured_bundle(parse_stub, format_name: str):
    await worker._chunks_for(
        payload={
            "blobPath": f"sources/lesson.{format_name}",
            "parseArtifact": _artifact(),
        },
        name=f"lesson.{format_name}",
        processing_plan=_plan(format_name=format_name, office=True),
        local_path="/shared/sources/source-1",
        source_key="sources/source-1",
        scope=worker.db.Scope("ws_1"),
        file_id="f_1",
        source_sha256="aa" * 32,
    )

    assert parse_stub["office"] is True
    assert parse_stub["chunked"][0]["text"] == "Photosynthesis"


async def test_donor_content_is_copied_before_the_destination_becomes_ready(
    monkeypatch,
):
    order: list[str] = []

    async def _pin(_workspace_id):
        return {
            "embedding_provider_slug": "deepinfra",
            "embedding_model_slug": "Qwen/Qwen3-Embedding-4B",
            "embedding_model_version": 1,
            "embedding_dim": 2560,
        }

    async def _attach(**_kwargs):
        return {"content_id": "rgc_dest", "created": True, "ready": False}

    async def _wait(association, **_kwargs):
        return association

    async def _copy(**_kwargs):
        order.append("copy")
        return True

    async def _publish(**_kwargs):
        order.append("ready")

    async def _described(**_kwargs):
        return None

    monkeypatch.setattr(worker.store, "workspace_embedding_pin", _pin)
    monkeypatch.setattr(worker.store, "attach_file_content", _attach)
    monkeypatch.setattr(worker, "_wait_for_content", _wait)
    monkeypatch.setattr(worker.store, "copy_content_from_donor", _copy)
    monkeypatch.setattr(worker.store, "publish_file_content", _publish)
    monkeypatch.setattr(worker.indexing, "fill_descriptor", _described)
    monkeypatch.setattr(
        worker,
        "_finish_ok",
        lambda *_args, **_kwargs: order.append("file-ready") or True,
    )
    monkeypatch.setattr(worker.progress, "publish", lambda *_args, **_kwargs: None)

    reused = await worker._reuse_donor(
        job={"id": "job_1", "attempts": 1},
        payload={
            "actorUserId": "u_1",
            "reservationId": "cr_1",
            "sourceRevision": 1,
            "sourceETag": "etag-a",
        },
        file_id="f_1",
        scope=worker.db.Scope("ws_1"),
        name="lesson.docx",
        kind="doc",
        route=ingest_plan.DOCUMENT_PARSE,
        donor={
            "id": "rgc_donor",
            "content_hash": "content-hash",
            "embedding_provider_slug": "deepinfra",
            "embedding_model_slug": "Qwen/Qwen3-Embedding-4B",
            "embedding_model_version": 1,
            "embedding_dim": 2560,
        },
        identity="pipeline-v1",
        source_sha256="aa" * 32,
    )

    assert reused
    assert order == ["copy", "ready", "file-ready"]


def test_content_hash_includes_citation_geometry():
    from pipeline.retrieval.chunking import Chunk, Region

    first = [
        Chunk(
            text="Identical words",
            page_start=1,
            page_end=1,
            regions=[Region(page=1, bbox=[10, 20, 30, 40])],
        )
    ]
    same = [
        Chunk(
            text="Identical words",
            page_start=1,
            page_end=1,
            regions=[Region(page=1, bbox=[10, 20, 30, 40])],
        )
    ]
    moved = [
        Chunk(
            text="Identical words",
            page_start=2,
            page_end=2,
            regions=[Region(page=2, bbox=[100, 200, 300, 400])],
        )
    ]

    assert worker.indexing.content_hash(first) == worker.indexing.content_hash(same)
    assert worker.indexing.content_hash(first) != worker.indexing.content_hash(moved)


def test_content_hash_includes_confidence_and_its_reasons():
    from dataclasses import replace

    from pipeline.retrieval.chunking import Chunk, Region

    high = Chunk(
        text="Identical words",
        page_start=1,
        page_end=1,
        regions=[Region(1, [10, 20, 30, 40])],
        confidence=1.0,
    )
    low = replace(high, confidence=0.5, confidence_reasons=["page text came from OCR"])
    other_reason = replace(low, confidence_reasons=["page has no text layer"])
    assert (
        len({worker.indexing.content_hash([c]) for c in (high, low, other_reason)}) == 3
    )
    assert worker.indexing.content_hash([low]) == worker.indexing.content_hash(
        [replace(low)]
    )


def test_the_source_is_downloaded_once_while_hashing_real_bytes(monkeypatch, tmp_path):
    """The uploader controls the checksum header, so it cannot be the cache key.

    Browsers PUT through a presigned URL that signs host and content-type only,
    leaving ``x-amz-checksum-sha256`` free for the client to set. Trusting it
    would let anyone claim the hash of a document they do not have and be handed
    that document's chunks and summary by the donor lookup.
    """
    import hashlib
    import io

    from pipeline.store import blobstore

    body = b"the real bytes"
    forged = hashlib.sha256(b"someone else's document").hexdigest()

    class FakeS3:
        def head_object(self, **_kwargs):
            return {"ContentLength": len(body), "ChecksumSHA256": forged}

        def get_object(self, **_kwargs):
            return {"Body": io.BytesIO(body)}

    monkeypatch.setattr(blobstore, "_s3_client", FakeS3)

    local_path, source_key, digest, cleanup = blobstore.fetch_local_hashed(
        "sources/f_1.pdf", str(tmp_path)
    )
    try:
        assert Path(local_path).read_bytes() == body
        assert source_key.startswith("sources/source-")
        assert digest == hashlib.sha256(body).hexdigest()
    finally:
        cleanup()


def test_a_vanished_source_reads_as_missing_rather_than_an_s3_error(
    monkeypatch, tmp_path
):
    from botocore.exceptions import ClientError

    from pipeline.store import blobstore

    class FakeS3:
        def get_object(self, **_kwargs):
            raise ClientError({"Error": {"Code": "NoSuchKey"}}, "GetObject")

    monkeypatch.setattr(blobstore, "_s3_client", FakeS3)

    with pytest.raises(FileNotFoundError):
        blobstore.fetch_local_hashed("sources/gone.pdf", str(tmp_path))


def test_persisted_local_source_is_checksum_verified_before_reuse(tmp_path):
    import hashlib

    from pipeline.store import blobstore

    source = tmp_path / "sources" / "source-1"
    source.parent.mkdir()
    source.write_bytes(b"document")
    digest = hashlib.sha256(b"document").hexdigest()

    local_path, key, actual, cleanup = blobstore.reuse_local_hashed(
        "sources/source-1", digest, str(tmp_path)
    )
    assert Path(local_path) == source
    assert key == "sources/source-1"
    assert actual == digest

    source.write_bytes(b"tampered")
    with pytest.raises(ValueError, match="checksum mismatch"):
        blobstore.reuse_local_hashed("sources/source-1", digest, str(tmp_path))
    assert not source.exists()
    cleanup()


async def test_a_full_parse_queue_puts_the_job_back_without_burning_an_attempt(
    parse_stub, monkeypatch, tmp_path
):
    """A parser 429 leaves the file pending and undoes the attempt; the source
    download is kept for the next claim."""
    from pipeline.jobs import CapacityWait

    yielded: list[str] = []
    downloads = 0

    async def _pin(_ws):
        return object()

    async def _embed_pin(_ws):
        return {
            "embedding_dim": 2560,
            "embedding_provider_slug": "deepinfra",
            "embedding_model_slug": "Qwen/Qwen3-Embedding-4B",
            "embedding_model_version": 1,
        }

    async def _no_donor(**_k):
        return None

    monkeypatch.setattr(worker, "_workspace_embedding_spec", _pin)
    monkeypatch.setattr(worker.store, "workspace_embedding_pin", _embed_pin)
    monkeypatch.setattr(
        worker.registry, "pins_from_payload", lambda *_a, **_k: object()
    )
    monkeypatch.setattr(worker.registry, "set_job_pins", lambda *_a, **_k: None)
    monkeypatch.setattr(worker, "_file_exists", lambda *_a, **_k: True)
    monkeypatch.setattr(worker, "_read_name", lambda *_a, **_k: "notes.pdf")
    monkeypatch.setattr(worker, "_account_allows_ingest", lambda *_a, **_k: True)
    monkeypatch.setattr(worker, "_record_source_sha", lambda *_a, **_k: None)
    monkeypatch.setattr(worker, "_require_current_source", lambda *_a, **_k: None)

    class FakeS3:
        def get_object(self, **_kwargs):
            nonlocal downloads
            downloads += 1
            return {"Body": io.BytesIO(b"document")}

    monkeypatch.setattr(worker.cfg, "parse_shared_dir", str(tmp_path))
    monkeypatch.setattr(worker.blobstore, "_s3_client", FakeS3)
    monkeypatch.setattr(worker, "_remember_local_source", lambda *_a, **_k: None)
    monkeypatch.setattr(worker.store, "find_ready_donor", _no_donor)
    monkeypatch.setattr(worker, "_set_file_status", lambda *_a, **_k: None)

    def _full(*_a, **_k):
        raise parser_client.ParserCapacityError("parser document queue is full")

    monkeypatch.setattr(worker.parser_client, "ensure_artifact", _full)
    monkeypatch.setattr(worker, "_release_parse_artifact", lambda _p: None)
    monkeypatch.setattr(
        worker, "_yield_for_capacity", lambda job, *_a, **_k: yielded.append(job["id"])
    )

    job = {
        "id": "job_wait",
        "type": "parse",
        "attempts": 1,
        "payload": _ingest_payload(),
    }
    for _ in range(2):
        with pytest.raises(CapacityWait):
            await worker.process_ingest_job(job)

    assert yielded == ["job_wait", "job_wait"]
    assert downloads == 1
    assert parse_stub["descriptor"] is None
    worker._cleanup_payload_source(job["payload"])


def _audio_job(monkeypatch, tmp_path, filetrans=None):
    """An audio ingest job with its database, bucket and providers faked:
    the job, what touched the source (``fetch``), and the re-pends."""
    touched: list[str] = []
    yields: list[tuple] = []

    async def _pin(_ws):
        return object()

    async def _embed_pin(_ws):
        return {
            "embedding_dim": 2560,
            "embedding_provider_slug": "deepinfra",
            "embedding_model_slug": "Qwen/Qwen3-Embedding-4B",
            "embedding_model_version": 1,
        }

    async def _no_donor(**_k):
        return None

    class FakeS3:
        def get_object(self, **_kwargs):
            touched.append("fetch")
            return {"Body": io.BytesIO(b"audio")}

    monkeypatch.setattr(worker, "_workspace_embedding_spec", _pin)
    monkeypatch.setattr(worker.store, "workspace_embedding_pin", _embed_pin)
    monkeypatch.setattr(
        worker.registry, "pins_from_payload", lambda *_a, **_k: object()
    )
    monkeypatch.setattr(worker.registry, "set_job_pins", lambda *_a, **_k: None)
    monkeypatch.setattr(worker, "_file_exists", lambda *_a, **_k: True)
    monkeypatch.setattr(worker, "_read_name", lambda *_a, **_k: "lecture.mp3")
    monkeypatch.setattr(worker, "_account_allows_ingest", lambda *_a, **_k: True)
    monkeypatch.setattr(worker, "_record_source_sha", lambda *_a, **_k: None)
    monkeypatch.setattr(worker, "_require_current_source", lambda *_a, **_k: None)
    monkeypatch.setattr(worker.cfg, "parse_shared_dir", str(tmp_path))
    monkeypatch.setattr(worker.blobstore, "_s3_client", FakeS3)
    monkeypatch.setattr(worker, "_remember_local_source", lambda *_a, **_k: None)
    monkeypatch.setattr(worker.store, "find_ready_donor", _no_donor)
    monkeypatch.setattr(worker, "_set_file_status", lambda *_a, **_k: None)
    monkeypatch.setattr(worker, "_audio_context", lambda *_a: "Workspace: Bio")
    monkeypatch.setattr(
        worker, "_yield_for_capacity", lambda *a, **k: yields.append((a, k))
    )
    payload = _ingest_payload(
        kind="audio",
        blobPath="sources/blob_1.mp3",
        processingPlan={
            "version": 2,
            "format": "mp3",
            "route": ingest_plan.AUDIO_TRANSCRIPTION,
            "parserRoute": "",
            "captionMode": "none",
            "office": False,
            "stages": [
                "fetch_source",
                "transcribe_audio",
                "persist_derived_text",
                "chunk",
                "index",
                "generate_derivatives",
            ],
            "resources": [
                "object_storage_read",
                "embedding_model",
                "ingest_model",
                "audio_transcription",
                "object_storage_write",
            ],
        },
        **({"filetrans": filetrans} if filetrans else {}),
    )
    payload["resourceRates"]["audio_transcription_second"] = {
        "version": 2,
        "unit": "second",
        "creditMicrosPerUnit": 16_667,
    }
    for key in ("parseArtifact", "parseJobId"):
        payload.pop(key)
    job = {"id": "job_audio", "type": "ingest", "attempts": 1, "payload": payload}
    return job, touched, yields


async def test_a_running_transcription_task_re_pends_its_job_as_processing(
    monkeypatch, tmp_path
):
    """While its task runs at Alibaba an audio job gives its claim back with
    the attempt undone, after the task's poll delay, as a poll rather than a
    capacity wait, and its file shows transcribing rather than queued. The
    poll comes first: a claim that finds the task running neither fetches,
    hashes nor measures the source. Once it succeeded, the claim takes the
    source and finishes with the result link it polled."""
    from pipeline.ingest import source_text

    stored = {"taskId": "task-1", "callId": "pc_1", "sha256": "ab" * 32}
    job, touched, yields = _audio_job(monkeypatch, tmp_path, stored)
    polls = [source_text.FiletransWait(7), "https://result.test/r.json"]

    async def _poll(state, *, job_id, attempt):
        assert (state, job_id, attempt) == (stored, "job_audio", 1)
        answer = polls.pop(0)
        if isinstance(answer, Exception):
            raise answer
        return {**state, "callId": "pc_2"}, answer

    async def _finish(**kwargs):
        assert kwargs["stored"] == {**stored, "callId": "pc_2"}
        assert kwargs["transcript_url"] == "https://result.test/r.json"
        assert touched == ["fetch"]
        raise source_text.FiletransWait(9)

    def _measured(_path):
        touched.append("measure")
        return 60.0

    monkeypatch.setattr(worker.source_text, "poll_task", _poll)
    monkeypatch.setattr(worker.source_text, "transcribe_audio_source", _finish)
    monkeypatch.setattr(worker.source_text, "audio_duration_seconds", _measured)

    with pytest.raises(source_text.FiletransWait):
        await worker.process_ingest_job(job)

    ((args, kwargs),) = yields
    assert args[0] is job and args[7:10] == ("transcribing", 7, "transcription_poll")
    assert kwargs == {"progress": ("transcribing", 20, "processing")}
    assert touched == []

    with pytest.raises(source_text.FiletransWait):
        await worker.process_ingest_job(job)
    assert yields[1][0][8] == 9 and touched == ["fetch"]
    worker._cleanup_payload_source(job["payload"])


async def test_an_audio_task_the_credits_cannot_cover_ends_the_file_refused(
    monkeypatch, tmp_path
):
    """The measured cost failed the credit gate before any task: the file
    ends failed as an ingest the account cannot take, uncharged, and the
    actor's credits were what was checked."""
    from pipeline.ingest import source_text

    job, _touched, yields = _audio_job(monkeypatch, tmp_path)
    failed: list[dict] = []

    async def _refused(**kwargs):
        assert kwargs["credit_user_id"] == job["payload"]["actorUserId"]
        raise source_text.AudioCreditsRefused("over the credits left")

    def _finish_fail(**kwargs):
        failed.append(kwargs)
        return False

    monkeypatch.setattr(worker.source_text, "transcribe_audio_source", _refused)
    monkeypatch.setattr(worker, "_finish_fail", _finish_fail)
    monkeypatch.setattr(worker, "_publish_progress", lambda *_a, **_k: None)

    await worker.process_ingest_job(job)

    (refusal,) = failed
    assert (refusal["error_category"], refusal["error_code"]) == (
        "accounting",
        "ingest_admission_refused",
    )
    assert "locked or over quota" in refusal["error"] and not yields
    worker._cleanup_payload_source(job["payload"])


@pytest.mark.parametrize(
    ("error", "message"),
    [
        (parser_client.ParserOOMError("memory exhausted"), "terminal parser resource"),
        (parser_client.ParserFormatMismatchError("not a .docx"), "not a .docx"),
    ],
)
async def test_terminal_parser_answers_fail_without_retry(monkeypatch, error, message):
    from pipeline.jobs import TerminalError

    monkeypatch.setattr(worker, "_set_file_status", lambda *_a: None)
    monkeypatch.setattr(worker.progress, "publish", lambda *_a, **_k: None)
    monkeypatch.setattr(
        worker.parser_client,
        "ensure_artifact",
        lambda *_a: (_ for _ in ()).throw(error),
    )

    with pytest.raises(TerminalError, match=message):
        await worker._ensure_document_artifact(
            job={"id": "job_parse", "attempts": 1},
            payload=_ingest_payload(),
            name="notes.pdf",
            processing_plan=_plan(),
            source_key="sources/source-1",
            source_sha256="aa" * 32,
            scope=worker.db.Scope("ws_1"),
            file_id="f_1",
        )


async def test_a_missing_ingest_field_fails_without_retry():
    from pipeline.jobs import TerminalError

    payload = _ingest_payload()
    del payload["processingPlan"]
    with pytest.raises(TerminalError, match="processing plan"):
        await worker.process_ingest_job(
            {"id": "job_1", "attempts": 1, "payload": payload}
        )


async def test_a_missing_source_etag_fails_explicitly():
    from pipeline.jobs import TerminalError

    payload = _ingest_payload()
    del payload["sourceETag"]
    with pytest.raises(TerminalError, match="sourceETag"):
        await worker.process_ingest_job(
            {"id": "job_1", "attempts": 1, "payload": payload}
        )


def test_caption_blob_pointer_is_best_effort(monkeypatch, caplog):
    def fail_pointer_write(*_args, **_kwargs):
        raise RuntimeError("database unavailable")

    monkeypatch.setattr(worker, "_record_caption_blob", fail_pointer_write)

    worker._record_caption_blob_best_effort(
        "f_1",
        "captions/source/v1.json",
        1,
        "etag-a",
        "u_1",
    )

    assert "could not record optional caption cache identity" in caplog.text


async def test_legacy_route_hints_are_not_required(monkeypatch):
    from pipeline.jobs import TerminalError

    async def _pin(_ws):
        raise TerminalError("stop after payload")

    monkeypatch.setattr(worker, "_workspace_embedding_spec", _pin)
    with pytest.raises(TerminalError, match="stop after payload"):
        await worker.process_ingest_job(
            {
                "id": "job_1",
                "attempts": 1,
                "payload": {
                    key: value
                    for key, value in _ingest_payload().items()
                    if key != "parseMode"
                },
            }
        )


async def test_unknown_job_type_is_terminal():
    from pipeline.jobs import TerminalError

    with pytest.raises(TerminalError, match="unknown job type"):
        await worker.process_job({"id": "job_1", "type": "summarize", "payload": {}})


async def test_blank_job_type_is_terminal():
    from pipeline.jobs import TerminalError

    with pytest.raises(TerminalError, match="missing job type"):
        await worker.process_job({"id": "job_1", "type": "", "payload": {}})


async def test_retry_records_parse_attempt_before_requeue(monkeypatch):
    from pipeline.jobs import RetryableError

    order: list[tuple[str, str]] = []

    def _record(*_args, **kwargs):
        order.append(("record", kwargs.get("outcome", _args[-1])))

    def _requeue(job, _error, **_classification):
        order.append(("requeue", job["id"]))
        return "pending"

    monkeypatch.setattr(worker, "_record_parse_attempt", _record)
    monkeypatch.setattr(worker, "_requeue", _requeue)
    monkeypatch.setattr(worker, "_require_current_source", lambda *_a, **_k: None)
    job = {
        "id": "job_metered_retry",
        "type": "parse",
        "attempts": 1,
        "payload": _ingest_payload(),
    }

    await worker._handle_job_failure(job, RetryableError("temporary"))

    assert order == [
        ("record", "retrying"),
        ("requeue", "job_metered_retry"),
    ]


async def test_post_parse_resource_failure_retries_without_parse_quarantine(
    monkeypatch,
):
    from pipeline.jobs import RetryableError

    events: list[tuple[str, str]] = []
    monkeypatch.setattr(worker, "_require_current_source", lambda *_a: None)
    monkeypatch.setattr(
        worker,
        "_record_parse_attempt",
        lambda *_a, **_k: events.append(("parse", "recorded")),
    )
    monkeypatch.setattr(
        worker,
        "_requeue",
        lambda job, _error, **_classification: (
            events.append(("requeue", job["id"])) or "pending"
        ),
    )

    await worker._handle_job_failure(
        {
            "id": "job_ingest",
            "type": "ingest",
            "attempts": 1,
            "payload": _ingest_payload(),
        },
        RetryableError("worker exceeded its memory allowance"),
    )

    assert events == [("requeue", "job_ingest")]


@pytest.mark.parametrize(
    "error",
    [
        worker.accounting.SettlementError("receipt rejected"),
        # Not a settlement failure, but deterministic all the same.
        worker.accounting.AccountingError("model capacity is not configured for p:m"),
    ],
)
async def test_an_accounting_error_does_not_requeue_ingest(monkeypatch, error):
    events: list[tuple[str, str]] = []
    monkeypatch.setattr(worker, "_release_parse_artifact", lambda _p: None)
    monkeypatch.setattr(worker, "_require_current_source", lambda *_a: None)
    monkeypatch.setattr(worker.obs, "capture_error", lambda *_a, **_k: None)
    monkeypatch.setattr(
        worker,
        "_requeue",
        lambda job, *_a, **_k: events.append(("requeue", job["id"])),
    )
    monkeypatch.setattr(
        worker,
        "_notify_ingest_terminal",
        lambda *_a, **_k: events.append(("terminal", "job_ingest")),
    )

    await worker._handle_job_failure(
        {
            "id": "job_ingest",
            "type": "ingest",
            "attempts": 1,
            "payload": _ingest_payload(),
        },
        error,
    )

    assert events == [("terminal", "job_ingest")]


_COLUMN_LIMIT = worker.InputLimitError(
    "tabular_column_limit", "delimited table exceeds the column limit"
)


_NO_SPEECH = worker.InputLimitError("no_speech", "no speech was found")


@pytest.mark.parametrize(
    ("error", "refresh", "captured", "code", "index_limit"),
    [
        (_COLUMN_LIMIT, False, False, "tabular_column_limit", "tabular_column_limit"),
        # A recording with no speech ends ready and unindexed, not failed.
        (_NO_SPEECH, False, False, "no_speech", "no_speech"),
        # An edited source over the limit keeps its published version.
        (_COLUMN_LIMIT, True, False, "tabular_column_limit", ""),
        (
            worker.TerminalError("source blob is missing"),
            False,
            True,
            "terminalerror",
            "",
        ),
    ],
)
async def test_input_limit_leaves_the_file_unindexed_without_a_sentry_event(
    monkeypatch, error, refresh, captured, code, index_limit
):
    """A file over a documented limit is not an error: the job fails with the
    limit's code and the file keeps it as its index limit."""
    captures: list[BaseException] = []
    terminal: list[tuple] = []
    payload = _ingest_payload()
    if refresh:
        payload["sourceRefresh"] = True
        monkeypatch.setattr(worker, "_source_refresh_published", lambda *_a: False)
    monkeypatch.setattr(worker, "_require_current_source", lambda *_a: None)
    monkeypatch.setattr(worker, "_cleanup_payload_source", lambda _p: None)
    monkeypatch.setattr(
        worker.obs, "capture_error", lambda exc, **_k: captures.append(exc)
    )
    monkeypatch.setattr(
        worker, "_notify_ingest_terminal", lambda *a: terminal.append(a)
    )

    await worker._handle_job_failure(
        {"id": "job_1", "type": "ingest", "attempts": 1, "payload": payload},
        error,
    )

    assert captures == ([error] if captured else [])
    ((*_rest, _category, error_code, limit),) = terminal
    assert (error_code, limit) == (code, index_limit)


@pytest.mark.parametrize("index_limit", ["", "tabular_column_limit"])
def test_finish_fail_keeps_a_file_over_a_limit_ready(monkeypatch, index_limit):
    writes: list[tuple] = []

    class _Recorder(_Conn):
        def execute(self, query, params):
            writes.append((" ".join(query.split()), *params))

    monkeypatch.setattr(worker.db, "connect", lambda: _Recorder())
    monkeypatch.setattr(worker, "_lost_claim", lambda *_a: False)
    monkeypatch.setattr(worker.db, "source_refresh_for", lambda _f: None)
    for name in (
        "set_file_status",
        "set_file_indexed_as_served",
        "set_file_index_limit",
        "set_job",
        "close_credit_reservation",
    ):
        monkeypatch.setattr(
            worker.db,
            name,
            lambda _cur, *a, _n=name: writes.append((_n, *a)) or False,
        )
    monkeypatch.setattr(worker.db, "finish_job_attempt", lambda _cur, **_k: None)

    assert (
        worker._finish_fail(
            file_id="f_1",
            job_id="job_1",
            error="delimited table exceeds the column limit",
            index_limit=index_limit,
        )
        is False
    )

    file_writes = [w for w in writes if w[0].startswith(("set_file", "DELETE"))]
    # indexed follows the alias; a file over a limit drops it first.
    if index_limit:
        assert file_writes == [
            ("DELETE FROM rag_file_contents WHERE file_id=%s", "f_1"),
            ("set_file_index_limit", "f_1", "tabular_column_limit"),
            ("set_file_status", "f_1", "ready"),
            ("set_file_indexed_as_served", "f_1"),
        ]
    else:
        assert file_writes == [
            ("set_file_status", "f_1", "failed"),
            ("set_file_indexed_as_served", "f_1"),
        ]
    assert (
        "set_job",
        "job_1",
        "failed",
        "delimited table exceeds the column limit",
    ) in writes


async def test_image_donor_cache_failure_falls_through(monkeypatch):
    async def embedding_pin(_workspace_id):
        return {
            "embedding_provider_slug": "provider",
            "embedding_model_slug": "model",
            "embedding_model_version": 1,
            "embedding_dim": 1024,
        }

    monkeypatch.setattr(worker.store, "workspace_embedding_pin", embedding_pin)

    async def unavailable_caption(*_args):
        raise OSError("B2 unavailable")

    monkeypatch.setattr(worker.caption_cache, "lookup", unavailable_caption)
    monkeypatch.setattr(
        worker.store,
        "attach_file_content",
        lambda **_kwargs: (_ for _ in ()).throw(
            AssertionError("donor must not attach without its cache object")
        ),
    )

    reused = await worker._reuse_donor(
        job={"id": "job_ingest", "attempts": 1},
        payload=_ingest_payload(),
        file_id="f_1",
        scope=worker.db.Scope("ws_1"),
        name="diagram.png",
        kind="image",
        route=ingest_plan.IMAGE_CAPTION,
        donor={
            "id": "content_donor",
            "content_hash": "hash",
            "embedding_provider_slug": "provider",
            "embedding_model_slug": "model",
            "embedding_model_version": 1,
            "embedding_dim": 1024,
        },
        identity="pipeline",
        source_sha256="ab" * 32,
    )

    assert reused is False


async def test_image_donor_reuses_authorized_caption_without_an_empty_artifact_key(
    monkeypatch,
):
    async def pin(_workspace):
        return {
            "embedding_provider_slug": "provider",
            "embedding_model_slug": "model",
            "embedding_model_version": 1,
            "embedding_dim": 1024,
        }

    async def caption(file_id, digest):
        assert (file_id, digest) == ("f_1", "ab" * 32)
        return "caption", "image-captions/eligible.json", 20

    async def attached(**_kwargs):
        return {"ready": True, "content_id": "content_donor"}

    async def wait(association, **_kwargs):
        return association

    async def captions(**_kwargs):
        return True

    async def described(**_kwargs):
        return None

    monkeypatch.setattr(worker.indexing, "fill_descriptor", described)
    monkeypatch.setattr(worker.store, "workspace_embedding_pin", pin)
    monkeypatch.setattr(worker.caption_cache, "lookup", caption)
    monkeypatch.setattr(worker.store, "attach_file_content", attached)
    monkeypatch.setattr(worker, "_wait_for_content", wait)
    monkeypatch.setattr(worker.store, "attach_donor_captions", captions)
    monkeypatch.setattr(worker, "_finish_ok", lambda *_a, **_k: True)
    monkeypatch.setattr(worker, "_publish_progress", lambda *_a, **_k: None)
    monkeypatch.setattr(
        worker.blobstore,
        "object_info",
        lambda _key: (_ for _ in ()).throw(
            AssertionError("image captions use resource lookup")
        ),
    )
    assert await worker._reuse_donor(
        job={"id": "job_ingest", "attempts": 1},
        payload=_ingest_payload(),
        file_id="f_1",
        scope=worker.db.Scope("ws_1"),
        name="diagram.png",
        kind="image",
        route=ingest_plan.IMAGE_CAPTION,
        donor={"id": "content_donor", "content_hash": "hash"},
        identity="pipeline",
        source_sha256="ab" * 32,
    )


@pytest.mark.parametrize("during", ["requeue", "terminal"])
async def test_replacement_between_failure_check_and_job_write_closes_job(
    monkeypatch, during
):
    from pipeline.jobs import RetryableError, TerminalError

    finished: list[tuple[str, int, str]] = []
    job = {
        "id": "job_raced_replacement",
        "type": "ingest",
        "attempts": 1,
        "payload": _ingest_payload(),
    }
    monkeypatch.setattr(worker, "_require_current_source", lambda *_a: None)
    monkeypatch.setattr(worker, "_record_parse_attempt", lambda *_a, **_k: None)
    monkeypatch.setattr(worker, "_release_parse_artifact", lambda _p: None)
    monkeypatch.setattr(
        worker,
        "_finish_superseded",
        lambda job_id, attempt, reservation_id: finished.append(
            (job_id, attempt, reservation_id)
        ),
    )

    if during == "requeue":
        monkeypatch.setattr(
            worker,
            "_requeue",
            lambda *_a, **_k: (_ for _ in ()).throw(
                worker.db.SourceSupersededError("replaced during requeue")
            ),
        )
        error = RetryableError("temporary")
    else:
        monkeypatch.setattr(worker.obs, "capture_error", lambda *_a, **_k: None)
        monkeypatch.setattr(
            worker,
            "_notify_ingest_terminal",
            lambda *_a, **_k: (_ for _ in ()).throw(
                worker.db.SourceSupersededError("replaced during terminal write")
            ),
        )
        error = TerminalError("permanent")

    await worker._handle_job_failure(job, error)

    assert finished == [("job_raced_replacement", 1, "cr_1")]


async def test_provider_busy_repends_once_then_fails_the_file(monkeypatch):
    """A busy provider hands the attempt back once (decided 2026-10-15)."""
    from pipeline import elitellm

    yields: list = []
    terminal: list = []
    requeued: list = []
    monkeypatch.setattr(worker, "_require_current_source", lambda *_a, **_k: None)
    monkeypatch.setattr(worker, "_read_name", lambda _fid: "notes.pdf")
    monkeypatch.setattr(
        worker, "_yield_for_capacity", lambda *a, **k: yields.append((a, k))
    )
    monkeypatch.setattr(worker, "_cleanup_payload_source", lambda _p: None)
    monkeypatch.setattr(
        worker, "_notify_ingest_terminal", lambda *a: terminal.append(a)
    )
    monkeypatch.setattr(worker.obs, "capture_error", lambda *_a, **_k: None)
    monkeypatch.setattr(
        worker, "_requeue", lambda *a, **_k: requeued.append(a) or "pending"
    )

    busy = elitellm.ProviderBusy(
        "slow down", status_code=429, retry_after=12, provider_retry_after=12
    )
    payload = _ingest_payload()
    payload["sourceRevision"] = 3
    job = {
        "id": "job_1",
        "type": "ingest",
        "attempts": 1,
        "provider_waits": 0,
        "payload": payload,
    }
    await worker._handle_job_failure(job, busy)
    assert requeued == [] and terminal == []
    ((args, kwargs),) = yields
    assert args[0] is job and args[1] == "f_1" and args[2] == worker.db.Scope("ws_1")
    assert args[7] == "waiting for the model to free up"
    assert args[8] == 12 and args[9] == "provider_busy"
    assert kwargs == {"count_provider_wait": True}

    job["provider_waits"] = 1
    await worker._handle_job_failure(job, busy)
    assert len(yields) == 1 and requeued == []
    ((*_args, category, code, index_limit),) = terminal
    assert (category, code, index_limit) == ("provider", "provider_busy", "")


@pytest.mark.asyncio
async def test_completed_source_publication_retry_skips_providers_and_processing(
    monkeypatch,
):
    payload = _ingest_payload(sourceRefresh=True)
    job = {"id": "job_1", "type": "ingest", "payload": payload}
    monkeypatch.setattr(
        worker, "_resume_source_publication", lambda received: received is job
    )
    monkeypatch.setattr(worker, "_release_parse_artifact", lambda _p: None)

    async def no_processing(*args, **kwargs):
        pytest.fail("publication retry must not resolve providers or repeat ingest")

    monkeypatch.setattr(worker, "_workspace_embedding_spec", no_processing)
    monkeypatch.setattr(worker, "_process_ingest_job", no_processing)
    await worker._process_ingest_job_bound(job)


# The keys Go's RequestMaterialIndex writes for a note index job.
_NOTE_PAYLOAD = {
    "actorUserId": "u_owner",
    "automatic": True,
    "materialId": "mat_1",
    "reservationId": "cr_1",
    "resourceRates": _ingest_payload()["resourceRates"],
    "revision": 3,
    "workspaceId": "ws_1",
}


class _NoteCursor:
    """Answers the source boundary's reads for one live note job claim."""

    rowcount = 1

    def __init__(self, accounts=None, locked_payload=None):
        self.accounts = accounts or [("u_owner", None, None, None)]
        self.locked_payload = locked_payload or _NOTE_PAYLOAD
        self.calls: list[str] = []
        self.result = None
        self.connection = self

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        return False

    def cursor(self):
        return self

    def commit(self):
        return None

    def execute(self, query, _params=()):
        statement = " ".join(query.split())
        self.calls.append(statement)
        if "FROM ingest_job_attempts a JOIN jobs j" in statement:
            self.result = ("job_1", _NOTE_PAYLOAD)
        elif (
            "SELECT type, status, attempts, lease_expires_at > now(), payload"
            in statement
        ):
            self.result = ("ingest", "running", 1, True, self.locked_payload)
        elif "SELECT job_id, attempt, job_type, status" in statement:
            self.result = ("job_1", 1, "ingest", "running")
        elif "SELECT type, payload FROM jobs" in statement:
            self.result = ("ingest", _NOTE_PAYLOAD)
        elif "FROM workspaces WHERE id=" in statement:
            self.result = ("u_owner",)
        elif "FROM users" in statement:
            self.result = self.accounts
        elif "cancel_pipeline_jobs" in statement or "SELECT 1 FROM jobs" in statement:
            self.result = (1,)
        else:
            self.result = None
        return self

    def fetchone(self):
        return self.result

    def fetchall(self):
        return self.result

    def ran(self, needle: str) -> bool:
        return any(needle in statement for statement in self.calls)


@pytest.mark.parametrize(
    ("accounts", "renewed"),
    [([("u_owner", None, None, None)], True), ([("u_owner", None, None, 1)], False)],
    ids=["live", "owner-deleting"],
)
def test_heartbeat_fences_a_note_job_on_its_owner_not_a_file(accounts, renewed):
    cur = _NoteCursor(accounts)

    assert worker.db.heartbeat_job(cur, "job_1", 180, 1) is renewed
    assert not cur.ran("FROM files")
    assert cur.ran("UPDATE jobs SET locked_at") is renewed
    assert cur.ran("cancel_pipeline_jobs") is not renewed


async def test_a_retryable_note_failure_requeues(monkeypatch):
    from pipeline.jobs import RetryableError

    cur = _NoteCursor()
    monkeypatch.setattr(worker.db, "connect", lambda: cur)
    job = {"id": "job_1", "type": "ingest", "attempts": 1, "payload": _NOTE_PAYLOAD}

    await worker._handle_job_failure(job, RetryableError("embedding timed out"))

    assert cur.ran("UPDATE jobs SET status='pending'")
    assert not cur.ran("cancel_pipeline_jobs")


@pytest.mark.parametrize("waits", [0, 1])
async def test_a_busy_provider_repends_a_note_job_once(monkeypatch, waits):
    from pipeline import elitellm

    cur = _NoteCursor()
    published: list = []
    monkeypatch.setattr(worker.db, "connect", lambda: cur)
    monkeypatch.setattr(
        worker.progress, "publish", lambda *a, **_k: published.append(a)
    )
    monkeypatch.setattr(worker.obs, "capture_error", lambda *_a, **_k: None)
    busy = elitellm.ProviderBusy(
        "slow down", status_code=429, retry_after=12, provider_retry_after=12
    )
    job = {
        "id": "job_1",
        "type": "ingest",
        "attempts": 1,
        "provider_waits": waits,
        "payload": _NOTE_PAYLOAD,
    }

    await worker._handle_job_failure(job, busy)

    repended = waits == 0
    # The attempt is handed back and the wait counted; no file or progress.
    assert cur.ran("provider_waits=provider_waits+1") is repended
    assert cur.ran("attempts=GREATEST(attempts-1, 0)") is repended
    # Past the cap the job fails, and migration 0082 parks the note.
    assert cur.ran("UPDATE jobs SET status=%s") is not repended
    assert not cur.ran("UPDATE files") and published == []


def test_the_claim_fence_loses_a_note_job_whose_note_changed():
    def fence(material_id):
        return worker.db.lock_pipeline_claim_boundary(
            _NoteCursor(),
            job_id="job_1",
            attempt=1,
            payload={**_NOTE_PAYLOAD, "materialId": material_id},
        )

    assert fence("mat_1") == "current"
    assert fence("mat_2") == "lost"


def test_provider_admission_binds_a_note_job_to_its_note():
    def admit(cur):
        worker.db._lock_ingest_provider_boundary(
            cur,
            session_id="cr_1",
            job_attempt_id=7,
            expected_actor="u_owner",
            expected_workspace="ws_1",
        )

    admit(_NoteCursor())
    with pytest.raises(RuntimeError, match="does not match its session"):
        admit(_NoteCursor(locked_payload={**_NOTE_PAYLOAD, "materialId": "mat_2"}))


async def test_a_failed_note_index_abandons_its_content_claim(monkeypatch):
    from pipeline.jobs import TerminalError

    abandoned: list[str] = []

    async def attach(**_kwargs):
        return {
            "content_id": "rgc_new",
            "previous_content_id": "rgc_old",
            "ready": False,
            "created": True,
        }

    async def refuse(**_kwargs):
        raise TerminalError("embedding refused")

    async def abandon(content_id):
        abandoned.append(content_id)

    async def embedding_spec(_ws):
        return object()

    monkeypatch.setattr(worker, "_workspace_embedding_spec", embedding_spec)
    monkeypatch.setattr(worker.registry, "pins_from_payload", lambda *_a, **_k: None)
    monkeypatch.setattr(worker.accounting, "bind_ingest", lambda *_a, **_k: None)
    monkeypatch.setattr(
        worker,
        "_fetch_material_text",
        lambda *_a: {"text": "# Cells\n\nbody", "blocks": []},
    )
    monkeypatch.setattr(worker.store, "attach_material_content", attach)
    monkeypatch.setattr(worker.indexing, "index_material", refuse)
    monkeypatch.setattr(worker.store, "abandon_content", abandon)
    job = {"id": "job_1", "type": "ingest", "attempts": 1, "payload": _NOTE_PAYLOAD}

    with pytest.raises(TerminalError):
        await worker._process_material_index_bound(job)
    assert abandoned == ["rgc_new"]


async def test_vlm_pages_join_their_page_and_unread_ones_are_reported(
    monkeypatch, tmp_path: Path
):
    (tmp_path / "vlm").mkdir()
    for page in (1, 3, 7, 8, 10):
        (tmp_path / "vlm" / f"{page}.jpg").write_bytes(str(page).encode())
    texts = {1: "Scanned page two", 7: "Page eight", 10: "Page eleven"}

    async def caption(*, data_url: str, exclusive: bool, **_kwargs):
        assert exclusive is False
        page = int(base64.b64decode(data_url.split(",", 1)[1]))
        return texts.get(page, ""), "", 0, False

    monkeypatch.setattr(worker.caption_cache, "caption", caption)
    token = worker._resource_rates.set(
        {worker._RESOURCE_VLM_PAGE: {"version": 1, "creditMicrosPerUnit": 1_000_000}}
    )
    try:
        blocks, unread = await worker._read_vlm_pages(
            [
                {"type": "text", "text": "one", "page_idx": 0},
                {"type": "text", "text": "two figure", "page_idx": 1},
                {"type": "text", "text": "three", "page_idx": 2},
                {"type": "text", "text": "ten", "page_idx": 9},
            ],
            tmp_path,
            "f_1",
            "scan.pdf",
        )
    finally:
        worker._resource_rates.reset(token)

    assert [(b["page_idx"], b["text"]) for b in blocks] == [
        (0, "one"),
        (1, "two figure"),
        (1, "Scanned page two"),
        (2, "three"),
        (7, "Page eight"),
        (9, "ten"),
        (10, "Page eleven"),
    ]
    assert blocks[2]["_recovery"] == worker.VLM_RECOVERY
    assert blocks[2]["bbox"] == [0, 0, 1000, 1000]
    assert unread == [4, 9]


async def test_a_busy_vlm_page_on_the_last_wait_stays_unread(
    monkeypatch, tmp_path: Path
):
    """Parts design §6: a page still busy once the job's re-pend is spent is
    unread (the file ends partial), not a provider_busy failure."""
    from pipeline import elitellm

    (tmp_path / "vlm").mkdir()
    for page in (0, 2):
        (tmp_path / "vlm" / f"{page}.jpg").write_bytes(str(page).encode())

    async def caption(*, data_url: str, read, **_kwargs):
        return (await read(data_url)) or "", "", 0, False

    async def read_page(data_url: str, *, credit_micros: int):
        if base64.b64decode(data_url.split(",", 1)[1]) == b"2":
            raise elitellm.ProviderBusy("VLM is busy")
        return "Scanned page one"

    monkeypatch.setattr(worker.caption_cache, "caption", caption)
    monkeypatch.setattr(worker.models, "read_page", read_page)
    token = worker._resource_rates.set(
        {worker._RESOURCE_VLM_PAGE: {"version": 1, "creditMicrosPerUnit": 1_000_000}}
    )
    try:
        with pytest.raises(elitellm.ProviderBusy):
            await worker._read_vlm_pages([], tmp_path, "f_1", "scan.pdf")
        blocks, unread = await worker._read_vlm_pages(
            [], tmp_path, "f_1", "scan.pdf", last_wait=True
        )
    finally:
        worker._resource_rates.reset(token)

    assert [b["text"] for b in blocks] == ["Scanned page one"]
    assert unread == [3]


async def test_one_job_reads_at_most_its_configured_pages_at_once(
    monkeypatch, tmp_path: Path
):
    """CAPY_VLM_PAGES_PER_JOB bounds one job's reads in flight (decision
    2026-10-21: 40 in production, 10 in UAT and local)."""
    import asyncio

    (tmp_path / "vlm").mkdir()
    for page in range(8):
        (tmp_path / "vlm" / f"{page}.jpg").write_bytes(str(page).encode())
    prepared = peak = 0
    original = asyncio.to_thread
    full = asyncio.Event()

    async def prepare(fn, *args, **kwargs):
        nonlocal prepared, peak
        if fn.__name__ == "read_bytes":
            prepared += 1
            peak = max(peak, prepared)
            if prepared == 3:
                full.set()
        return await original(fn, *args, **kwargs)

    async def caption(**_kwargs):
        nonlocal prepared
        await asyncio.wait_for(full.wait(), timeout=2)
        prepared -= 1
        return "Scanned page", "", 0, False

    monkeypatch.setattr(worker.asyncio, "to_thread", prepare)
    monkeypatch.setattr(worker.caption_cache, "caption", caption)
    monkeypatch.setattr(worker.cfg, "vlm_pages_per_job", 3)
    token = worker._resource_rates.set(
        {worker._RESOURCE_VLM_PAGE: {"version": 1, "creditMicrosPerUnit": 1_000_000}}
    )
    try:
        _, unread = await worker._read_vlm_pages([], tmp_path, "f_1", "scan.pdf")
    finally:
        worker._resource_rates.reset(token)

    assert unread == [] and peak == 3


@pytest.mark.parametrize(("per_job", "started"), [("40", True), ("0", False)])
def test_the_per_job_page_reads_need_at_least_one(per_job: str, started: bool):
    import os
    import subprocess
    import sys

    env = {**os.environ, "CAPY_VLM_PAGES_PER_JOB": per_job}
    run = subprocess.run(
        [
            sys.executable,
            "-c",
            "from pipeline.config import cfg; print(cfg.vlm_pages_per_job)",
        ],
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )
    if started:
        assert run.stdout.split() == [per_job]
    else:
        assert "CAPY_VLM_PAGES_PER_JOB must be at least 1" in run.stderr


async def test_refresh_reads_vlm_pages_through_the_caption_cache(
    monkeypatch, tmp_path: Path
):
    """A source refresh reads its text-less pages instead of failing as
    superseded (which left an edited deck looping). Its caption association
    stays unpublished and the digest goes on the refresh candidate."""
    jpeg = b"\xff\xd8slide"
    (tmp_path / "vlm").mkdir()
    (tmp_path / "vlm" / "0.jpg").write_bytes(jpeg)
    executed: list[tuple[str, tuple]] = []

    class Connection:
        rowcount = 1

        def __enter__(self):
            return self

        def __exit__(self, *_args):
            return False

        def transaction(self):
            return self

        def cursor(self):
            return self

        def execute(self, query, params=()):
            executed.append((" ".join(query.split()), params))

        def fetchone(self):
            return None

    sync_db = worker.caption_cache.sync_db
    monkeypatch.setattr(sync_db, "connect", Connection)
    monkeypatch.setattr(
        sync_db, "lock_pipeline_claim_boundary", lambda *_a, **_k: "current"
    )
    monkeypatch.setattr(sync_db, "require_current_file_source", lambda *_a: None)

    async def persist(file_id, digest, path, raw):
        # Only the association write; the cleanup row and the upload are B2's.
        worker.caption_cache._persist_ingest(file_id, digest, path, raw)

    async def read_page(_url, *, credit_micros):
        return "Slide title"

    monkeypatch.setattr(worker.caption_cache, "_persist", persist)
    monkeypatch.setattr(worker.models, "read_page", read_page)
    job = {
        "id": "job_refresh",
        "attempts": 1,
        "payload": {
            "fileId": "f_1",
            "sourceRefresh": True,
            "sourceLeaseToken": "lease",
            "sourceRevision": 1,
            "sourceETag": "etag-b",
        },
    }
    source = worker.db.bind_source_refresh(job)
    rates = worker._resource_rates.set(
        {worker._RESOURCE_VLM_PAGE: {"version": 1, "creditMicrosPerUnit": 1_000_000}}
    )
    try:
        blocks, unread = await worker._read_vlm_pages([], tmp_path, "f_1", "deck.pptx")
    finally:
        worker._resource_rates.reset(rates)
        worker.db.reset_source_refresh(source)

    assert [b["text"] for b in blocks] == ["Slide title"] and unread == []
    inserts = [p for q, p in executed if "INSERT INTO image_caption_associations" in q]
    assert len(inserts) == 2 and all(p[-1] is False for p in inserts)
    assert not any("SET published=true" in q for q, _ in executed)
    digest = hashlib.sha256(b"vlm-page\0" + jpeg).hexdigest()
    assert [p for q, p in executed if "UPDATE source_refresh_candidates" in q] == [
        (digest, digest, "f_1", "job_refresh", "lease")
    ]


def _busy() -> Exception:
    from pipeline import elitellm

    return elitellm.ProviderBusy("summary model is busy", retry_after=7)


async def _noop_capture(*_args):
    return None


def _summary_path(monkeypatch, *, ready: bool, summary_error, fill_error=None):
    """Fakes for _process_ingest_job from the content claim on: the content
    is new (indexed here) or already published (the content-reuse path)."""
    seen: dict[str, list] = {
        "index": [],
        "publish": [],
        "fill": [],
        "finish": [],
        "note_rule": [],
    }

    async def _pin(_ws):
        return {
            "embedding_provider_slug": "deepinfra",
            "embedding_model_slug": "Qwen/Qwen3-Embedding-4B",
            "embedding_model_version": 1,
            "embedding_dim": 2560,
        }

    async def _none(**_kwargs):
        return None

    async def _chunks(**_kwargs):
        return ["chunk"], [], None

    async def _attach(**_kwargs):
        return {"content_id": "rgc_1", "created": not ready, "ready": ready}

    async def _wait(association, **_kwargs):
        return association

    async def _index(**kwargs):
        seen["index"].append(kwargs["content_id"])
        seen["note_rule"].append(kwargs["note_rule"])
        return {"chunks": 1, "summary_error": summary_error}

    async def _publish(**kwargs):
        seen["publish"].append(kwargs["content_id"])

    async def _fill(**kwargs):
        seen["fill"].append(kwargs["content_id"])
        seen["note_rule"].append(kwargs["note_rule"])
        return fill_error

    def _finish(*_args, **kwargs):
        seen["finish"].append(kwargs)
        return True

    monkeypatch.setattr(worker, "_file_exists", lambda *_a: True)
    monkeypatch.setattr(worker, "_read_name", lambda *_a: "notes.txt")
    monkeypatch.setattr(worker, "_require_current_source", lambda *_a: None)
    monkeypatch.setattr(worker, "_account_allows_ingest", lambda *_a: True)
    monkeypatch.setattr(worker, "_record_source_sha", lambda *_a: None)
    monkeypatch.setattr(
        worker,
        "_acquire_local_source",
        lambda *_a: ("/shared/sources/s", "sources/s", "aa" * 32, lambda: None),
    )
    monkeypatch.setattr(worker.store, "workspace_embedding_pin", _pin)
    monkeypatch.setattr(worker.store, "find_ready_donor", _none)
    monkeypatch.setattr(worker, "_chunks_for", _chunks)
    monkeypatch.setattr(worker.indexing, "content_hash", lambda _chunks: "digest")
    monkeypatch.setattr(worker.store, "attach_file_content", _attach)
    monkeypatch.setattr(worker, "_wait_for_content", _wait)
    monkeypatch.setattr(worker.indexing, "index_file", _index)
    monkeypatch.setattr(worker.store, "publish_file_content", _publish)
    monkeypatch.setattr(worker.indexing, "fill_descriptor", _fill)
    monkeypatch.setattr(worker, "_finish_ok", _finish)
    monkeypatch.setattr(worker, "_capture_thumbnail", _noop_capture)
    monkeypatch.setattr(worker, "_release_parse_artifact", lambda _p: None)
    monkeypatch.setattr(worker.progress, "publish", lambda *_a, **_k: None)
    return seen


async def _run_text_ingest(
    waits: int,
    kind: str = "txt",
    format_name: str = "txt",
    route: str = ingest_plan.RAW_TEXT,
) -> None:
    await worker._process_ingest_job(
        {"id": "job_1", "type": "ingest", "attempts": 1, "provider_waits": waits},
        _ingest_payload(),
        "f_1",
        worker.db.Scope("ws_1"),
        kind,
        _plan(route, format_name=format_name),
    )


async def test_summary_busy_publishes_then_repends_once(monkeypatch):
    """Parts design test 2: a busy summary provider publishes the content
    (searchable, chunks embedded once) and re-pends; the re-claim reuses the
    published content and only fills the descriptor, and a provider busy
    again leaves it pending instead of failing the file."""
    from pipeline import elitellm

    seen = _summary_path(monkeypatch, ready=False, summary_error=_busy())
    with pytest.raises(elitellm.ProviderBusy):
        await _run_text_ingest(waits=0)
    assert seen["index"] == ["rgc_1"] and seen["publish"] == ["rgc_1"]
    assert seen["finish"] == []

    seen = _summary_path(
        monkeypatch, ready=True, summary_error=None, fill_error=_busy()
    )
    await _run_text_ingest(waits=1)
    assert seen["index"] == [] and seen["fill"] == ["rgc_1"]
    (finish,) = seen["finish"]
    assert finish["missing"] == worker.Missing(summary="summary model is busy")
    assert finish["content_id"] == "rgc_1"

    seen = _summary_path(monkeypatch, ready=True, summary_error=None)
    await _run_text_ingest(waits=1)
    assert seen["finish"][0]["missing"] == worker.COMPLETE


@pytest.mark.parametrize("waits", [0, 1])
async def test_the_spent_re_pend_reaches_the_vlm_page_reads(
    monkeypatch, parse_stub, waits
):
    chunks_for = worker._chunks_for
    _summary_path(monkeypatch, ready=False, summary_error=None)
    monkeypatch.setattr(worker, "_chunks_for", chunks_for)
    monkeypatch.setattr(worker, "_read_name", lambda *_a: "scan.pdf")
    last_waits = []

    async def _read(content_list, *_args, last_wait):
        last_waits.append(last_wait)
        return content_list, []

    monkeypatch.setattr(worker, "_read_vlm_pages", _read)
    await worker._process_ingest_job(
        {"id": "job_1", "type": "ingest", "attempts": 1, "provider_waits": waits},
        _ingest_payload(parseArtifact=_artifact()),
        "f_1",
        worker.db.Scope("ws_1"),
        "pdf",
        _plan(),
    )
    assert last_waits == [waits >= worker.PROVIDER_WAITS_MAX]


@pytest.mark.parametrize(
    ("kind", "format_name", "route"),
    [
        ("txt", "txt", ingest_plan.RAW_TEXT),
        ("txt", "py", ingest_plan.RAW_TEXT),
        ("md", "md", ingest_plan.RAW_TEXT),
        ("json", "json", ingest_plan.RAW_TEXT),
        ("sheet", "csv", ingest_plan.DELIMITED_TEXT),
        ("sheet", "tsv", ingest_plan.DELIMITED_TEXT),
    ],
)
async def test_a_plain_text_file_takes_the_note_summary_rule(
    monkeypatch, kind, format_name, route
):
    """Q457, Q458: every uploaded file edited as plain text (txt, code files
    included, md, json, and csv and tsv, whose kind is `sheet` as an XLSX's
    is) follows the note rule, written on a new index and filled on the
    content-reuse path; PDF, Office and images keep the 2% gate."""
    for ready in (False, True):
        seen = _summary_path(monkeypatch, ready=ready, summary_error=None)
        monkeypatch.setattr(worker, "_read_name", lambda *_a: f"notes.{format_name}")
        await _run_text_ingest(waits=0, kind=kind, format_name=format_name, route=route)
        assert seen["note_rule"] == [True]
    for other in (ingest_plan.DOCUMENT_PARSE, ingest_plan.IMAGE_CAPTION):
        assert not worker._note_rule(other)


async def test_a_failed_summary_finishes_the_file_with_the_summary_missing(
    monkeypatch,
):
    seen = _summary_path(
        monkeypatch, ready=False, summary_error=RuntimeError("401 key revoked")
    )
    await _run_text_ingest(waits=0)
    assert seen["publish"] == ["rgc_1"]
    assert seen["finish"][0]["missing"] == worker.Missing(summary="401 key revoked")


@pytest.mark.parametrize("job_type", ["ingest", "parse"])
async def test_a_donor_with_a_pending_descriptor_is_filled_for_the_new_file(
    monkeypatch, job_type
):
    """Parts design test 9 (Q9): an ingest worker fills the copied content's
    descriptor inline; a parse coordinator, which holds no provider keys,
    hands off a parts-only continuation instead of finishing the file."""
    calls: list[str] = []

    async def _pin(_workspace_id):
        return {
            "embedding_provider_slug": "deepinfra",
            "embedding_model_slug": "Qwen/Qwen3-Embedding-4B",
            "embedding_model_version": 1,
            "embedding_dim": 2560,
        }

    async def _attach(**_kwargs):
        return {"content_id": "rgc_dest", "created": True, "ready": False}

    async def _wait(association, **_kwargs):
        return association

    async def _copied(**_kwargs):
        return True

    async def _publish(**_kwargs):
        calls.append("publish")

    async def _pending(_content_id):
        return False

    async def _fill(**kwargs):
        calls.append(f"fill {kwargs['content_id']}")

    def _handoff(**kwargs):
        calls.append(f"handoff {kwargs['artifact']}")
        return True

    def _finish(*_args, **kwargs):
        calls.append(f"finish {kwargs['missing']}")
        return True

    monkeypatch.setattr(worker.store, "workspace_embedding_pin", _pin)
    monkeypatch.setattr(worker.store, "attach_file_content", _attach)
    monkeypatch.setattr(worker, "_wait_for_content", _wait)
    monkeypatch.setattr(worker.store, "copy_content_from_donor", _copied)
    monkeypatch.setattr(worker.store, "publish_file_content", _publish)
    monkeypatch.setattr(worker.store, "has_content_summary", _pending)
    monkeypatch.setattr(worker.indexing, "fill_descriptor", _fill)
    monkeypatch.setattr(worker, "_handoff_parsed_artifact", _handoff)
    monkeypatch.setattr(worker, "_finish_ok", _finish)
    monkeypatch.setattr(worker.progress, "publish", lambda *_a, **_k: None)

    assert await worker._reuse_donor(
        job={"id": "job_1", "type": job_type, "attempts": 1},
        payload=_ingest_payload(),
        file_id="f_1",
        scope=worker.db.Scope("ws_1"),
        name="lesson.pdf",
        kind="pdf",
        route=ingest_plan.DOCUMENT_PARSE,
        donor={
            "id": "rgc_donor",
            "content_hash": "content-hash",
            "embedding_provider_slug": "deepinfra",
            "embedding_model_slug": "Qwen/Qwen3-Embedding-4B",
            "embedding_model_version": 1,
            "embedding_dim": 2560,
        },
        identity="pipeline-v1",
        source_sha256="aa" * 32,
    )

    if job_type == "ingest":
        assert calls == ["publish", "fill rgc_dest", f"finish {worker.COMPLETE}"]
    else:
        assert calls == ["publish", "handoff None"]


def test_a_parts_only_handoff_enqueues_a_continuation_without_a_bundle(monkeypatch):
    events: list[tuple] = []
    payload = _ingest_payload()
    payload.pop("parseArtifact")
    payload.pop("parseJobId")
    payload["localSource"] = {"key": "sources/source-1", "sha256": "aa" * 32}
    monkeypatch.setattr(worker.db, "connect", lambda: _Conn())
    monkeypatch.setattr(worker, "_lost_claim", lambda *_a: False)
    monkeypatch.setattr(
        worker.db,
        "enqueue_job",
        lambda _cur, job_id, job_type, queued: events.append(
            (job_id, job_type, queued)
        ),
    )
    monkeypatch.setattr(worker.db, "set_job", lambda *_a: None)
    monkeypatch.setattr(worker.obs, "take_parse_usage", worker.obs.ParseUsage)

    assert worker._handoff_parsed_artifact(
        job={"id": "job_parse", "attempts": 1},
        payload=payload,
        file_id="f_1",
        workspace_id="ws_1",
        artifact=None,
    )

    ((job_id, job_type, queued),) = events
    assert (job_id, job_type) == ("job_parse_ingest", "ingest")
    assert queued["partsOnly"] is True and queued["parseJobId"] == "job_parse"
    assert "parseArtifact" not in queued and "localSource" not in queued


@pytest.mark.parametrize(
    ("unread", "message"),
    [
        ([], "parse produced no indexable content"),
        ([2, 3], "2 pages could not be read"),
    ],
)
async def test_an_empty_parse_is_refused_before_it_is_attached(
    monkeypatch, unread, message
):
    """Published empty content would be a passage-less donor: the worker
    fails the file before attaching anything."""
    from pipeline.jobs import TerminalError

    _summary_path(monkeypatch, ready=False, summary_error=None)

    async def _empty(**_kwargs):
        return [], unread, None

    async def _forbidden(**_kwargs):
        pytest.fail("an empty parse must not be attached")

    monkeypatch.setattr(worker, "_chunks_for", _empty)
    monkeypatch.setattr(worker.store, "attach_file_content", _forbidden)

    with pytest.raises(TerminalError, match=message):
        await _run_text_ingest(waits=0)


async def test_a_parts_only_document_job_skips_the_parse_handoff(monkeypatch):
    """A partsOnly continuation of a PDF has no bundle and goes straight to the
    fill, with no "queued" progress first."""
    reached: list[tuple] = []
    events: list[tuple] = []

    async def _spec(_ws):
        return object()

    async def _parts(job, payload, file_id, ws, name, route):
        reached.append((job["id"], file_id, ws, name))

    monkeypatch.setattr(worker, "_workspace_embedding_spec", _spec)
    monkeypatch.setattr(worker.registry, "pins_from_payload", lambda *_a, **_k: None)
    monkeypatch.setattr(worker.registry, "set_job_pins", lambda *_a, **_k: None)
    monkeypatch.setattr(worker.accounting, "bind_ingest", lambda *_a, **_k: None)
    monkeypatch.setattr(worker, "_resume_source_publication", lambda _job: False)
    monkeypatch.setattr(worker, "_file_exists", lambda *_a: True)
    monkeypatch.setattr(worker, "_read_name", lambda *_a: "notes.pdf")
    monkeypatch.setattr(worker, "_require_current_source", lambda *_a: None)
    monkeypatch.setattr(worker, "_account_allows_ingest", lambda *_a: True)
    monkeypatch.setattr(worker, "_process_parts_bound", _parts)
    monkeypatch.setattr(worker.progress, "publish", lambda *a, **_k: events.append(a))
    payload = _ingest_payload(partsOnly=True)
    payload.pop("parseArtifact")
    payload.pop("parseJobId")

    await worker._process_ingest_job_bound(
        {"id": "job_parts", "type": "ingest", "attempts": 1, "payload": payload}
    )

    assert reached == [("job_parts", "f_1", worker.db.Scope("ws_1"), "notes.pdf")]
    assert events == []


# ------------------------------------------------- legacy Office conversion


def _legacy_job(job_type: str = "parse", **payload) -> dict:
    """A legacy Office upload's job: an ordinary parse payload on the
    legacy_convert route, plus the uploader's Office picture cap."""
    return {
        "id": "job_convert",
        "type": job_type,
        "attempts": 2,
        "payload": _ingest_payload(
            blobPath="sources/blob_1.doc",
            kind="doc",
            processingPlan={
                "version": 2,
                "format": "doc",
                "route": "legacy_convert",
                "convertTo": "docx",
                "captionMode": "none",
                "office": True,
                "stages": ["fetch_source", "convert_legacy", "replace_source"],
                "resources": [
                    "object_storage_read",
                    "object_storage_write",
                    "document_parser",
                    "shared_parse_spool",
                ],
            },
            parseArtifact=None,
            parseJobId=None,
            **{"imageMaxBytes": 2_000_000, **payload},
        ),
    }


@pytest.fixture
def legacy(monkeypatch):
    """The parse coordinator around one legacy conversion: the parser, the
    picture rule, the bucket and the gateway are recorded; anything that would
    parse, index or finish the job fails the test."""
    state: dict[str, Any] = {
        "answer": (
            200,
            {
                "fileId": "f_1",
                "name": "notes.docx",
                "status": "converted",
                "parseJobId": "job_next",
            },
        ),
        "claim_lost": True,
        "converted": [],
        "pictures": [],
        "puts": [],
        "posts": [],
        "heartbeat_stopped_after_posts": [],
        "events": [],
        "lost": [],
        "closed": [],
        "cleaned": [],
    }

    class _Redis:
        def publish(self, _channel, event):
            # Only what is published once the gateway has answered.
            if state["posts"]:
                state["events"].append(json.loads(event))

    async def _pin(_ws):
        return object()

    def _never(*_a, **_k):
        raise AssertionError("a legacy conversion parsed, indexed or finished")

    def _convert(**kwargs):
        state["converted"].append(kwargs)
        return b"converted"

    def _pictures(data, image_max_bytes, deadline):
        state["pictures"].append((data, image_max_bytes))
        assert deadline > worker.time.monotonic()
        return b"stored", 3

    def _post(path, body):
        state["posts"].append((path, body))
        return state["answer"]

    def _lost(job_id, attempt, _payload):
        state["lost"].append((job_id, attempt))
        return state["claim_lost"]

    monkeypatch.setattr(worker, "_workspace_embedding_spec", _pin)
    monkeypatch.setattr(
        worker.registry, "pins_from_payload", lambda *_a, **_k: object()
    )
    monkeypatch.setattr(worker.registry, "set_job_pins", lambda *_a, **_k: None)
    monkeypatch.setattr(worker, "_file_exists", lambda *_a: True)
    monkeypatch.setattr(worker, "_read_name", lambda *_a: "notes.doc")
    monkeypatch.setattr(worker, "_account_allows_ingest", lambda *_a: True)
    monkeypatch.setattr(worker, "_record_source_sha", lambda *_a: None)
    monkeypatch.setattr(worker, "_require_current_source", lambda *_a: None)
    monkeypatch.setattr(worker, "_set_file_status", lambda *_a: None)
    monkeypatch.setattr(worker.progress, "_redis", _Redis)
    monkeypatch.setattr(
        worker,
        "_acquire_local_source",
        lambda *_a: (
            "/spool/sources/source-1",
            "sources/source-1",
            "aa" * 32,
            lambda: state["cleaned"].append(True),
        ),
    )
    monkeypatch.setattr(worker.cfg, "gateway_url", "http://gateway:8080")
    monkeypatch.setattr(worker.cfg, "pipeline_secret", "secret")
    monkeypatch.setattr(worker.parser_client, "convert_legacy", _convert)
    monkeypatch.setattr(worker.import_stage, "office_pictures", _pictures)
    monkeypatch.setattr(
        worker.blobstore, "write_bytes", lambda *args: state["puts"].append(args)
    )
    monkeypatch.setattr(worker.import_stage, "gateway_post", _post)
    monkeypatch.setattr(
        worker,
        "_stop_heartbeat",
        lambda: state["heartbeat_stopped_after_posts"].append(len(state["posts"])),
    )
    monkeypatch.setattr(worker, "_close_lost_conversion", _lost)
    monkeypatch.setattr(
        worker, "_close_converted", lambda job_id: state["closed"].append(job_id)
    )
    for name in ("_finish_ok", "_finish_job_ok", "_handoff_parsed_artifact"):
        monkeypatch.setattr(worker, name, _never)
    monkeypatch.setattr(worker.store, "find_ready_donor", _never)
    monkeypatch.setattr(worker.db, "enqueue_job", _never)
    return state


async def test_a_legacy_office_job_converts_and_hands_the_file_to_the_gateway(legacy):
    """Fetched as a parse, converted by the parser, given an imported Office
    file's picture rule, put under incoming/ and handed to the gateway, which
    finishes the job: the worker stops its heartbeat before asking, closes
    only its own attempt record and tells the list the file now waits for
    its parse."""
    await worker.process_ingest_job(_legacy_job())

    assert legacy["converted"] == [
        {
            "source_key": "sources/source-1",
            "source_sha256": "aa" * 32,
            "upload_name": "notes.doc",
            "convert_to": "docx",
            "request_id": "job_convert",
        }
    ]
    assert legacy["pictures"] == [(b"converted", 2_000_000)]
    assert legacy["puts"] == [
        (
            "incoming/legacy-convert/job_convert.docx",
            b"stored",
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        )
    ]
    assert legacy["posts"] == [
        (
            "/api/internal/files/convert",
            {
                "jobId": "job_convert",
                "attempt": 2,
                "fileId": "f_1",
                "incomingKey": "incoming/legacy-convert/job_convert.docx",
                "actualSize": 6,
                "sha256": hashlib.sha256(b"stored").hexdigest(),
                "removedPictures": 3,
            },
        )
    ]
    assert legacy["heartbeat_stopped_after_posts"] == [0]
    assert legacy["closed"] == ["job_convert"] and legacy["cleaned"] == [True]
    assert legacy["events"] == [
        {
            "fileId": "f_1",
            "workspaceId": "ws_1",
            "stage": "queued",
            "pct": 5,
            "status": "pending",
            "message": "",
        }
    ]


async def test_a_file_converted_with_parsing_off_is_announced_ready(legacy):
    legacy["answer"][1]["parseJobId"] = None

    await worker.process_ingest_job(_legacy_job())

    assert legacy["events"] == [
        {
            "fileId": "f_1",
            "workspaceId": "ws_1",
            "stage": "done",
            "pct": 100,
            "status": "ready",
            "message": "notes.docx: stored without parsing (not indexed for retrieval).",
            "indexed": False,
        }
    ]


async def test_a_lost_conversion_claim_is_closed_and_leaves_no_source(legacy):
    """The gateway's 409: the worker's own check closes the claim (and its
    attempt record) at once, the spool source goes, and nothing is announced
    or closed as converted."""
    legacy["answer"] = (409, {"code": "convert_claim_lost"})

    await worker.process_ingest_job(_legacy_job())

    assert len(legacy["posts"]) == 1
    assert legacy["lost"] == [("job_convert", 2)]
    assert legacy["cleaned"] == [True]
    assert legacy["closed"] == [] and legacy["events"] == []


async def test_a_refused_claim_this_run_still_holds_is_left_to_the_retry(legacy):
    from pipeline.jobs import RetryableError

    legacy["answer"] = (409, {"code": "convert_claim_lost"})
    legacy["claim_lost"] = False

    with pytest.raises(RetryableError, match="still holds"):
        await worker.process_ingest_job(_legacy_job())
    assert legacy["closed"] == [] and legacy["cleaned"] == []


@pytest.mark.parametrize("lost", [True, False])
def test_a_lost_conversion_claim_closes_this_runs_attempt_record(monkeypatch, lost):
    checked: list[tuple] = []
    closed: list[dict] = []
    payload = _legacy_job()["payload"]

    def claim(_cur, *args):
        checked.append(args)
        return lost

    monkeypatch.setattr(worker.db, "connect", _Conn)
    monkeypatch.setattr(worker, "_lost_claim", claim)
    monkeypatch.setattr(
        worker.db, "finish_job_attempt", lambda _cur, **kwargs: closed.append(kwargs)
    )
    monkeypatch.setattr(worker.telemetry, "current_attempt_id", lambda: 41)

    assert worker._close_lost_conversion("job_convert", 2, payload) is lost
    assert checked == [("job_convert", 2, payload)]
    assert [(c["attempt_id"], c["outcome"], c["error_code"]) for c in closed] == (
        [(41, "superseded", "convert_claim_lost")] if lost else []
    )


def test_the_handover_stops_the_claimed_jobs_heartbeat():
    stop = worker.threading.Event()
    worker._heartbeat_stop.set(stop)

    worker._stop_heartbeat()

    assert stop.is_set()


async def test_a_failed_put_is_retried_and_hands_nothing_over(legacy, monkeypatch):
    from pipeline.jobs import RetryableError

    def unreachable(*_a):
        raise OSError("bucket unreachable")

    monkeypatch.setattr(worker.blobstore, "write_bytes", unreachable)

    with pytest.raises(RetryableError, match="B2 upload failed"):
        await worker.process_ingest_job(_legacy_job())
    assert legacy["posts"] == [] and legacy["heartbeat_stopped_after_posts"] == []


async def test_a_coordinator_without_a_gateway_fails_no_file_for_good(
    legacy, monkeypatch
):
    from pipeline.jobs import RetryableError

    monkeypatch.setattr(worker.cfg, "pipeline_secret", "")

    with pytest.raises(RetryableError, match="PIPELINE_SECRET"):
        await worker.process_ingest_job(_legacy_job())
    assert legacy["converted"] == []


@pytest.mark.parametrize(
    "failure",
    [
        parser_client.ParserClientError("remote parse 400: bad request"),
        parser_client.requests.ConnectionError("connection refused"),
        parser_client.requests.ConnectTimeout("no route"),
    ],
)
async def test_a_parser_that_never_took_the_conversion_leaves_the_retry(
    legacy, monkeypatch, failure
):
    """Only these keep the job's second attempt: every answer that may mean
    the conversion ran is a TerminalError (the test after this one)."""
    from pipeline import jobs

    def fails(**_kwargs):
        raise failure

    monkeypatch.setattr(worker.parser_client, "convert_legacy", fails)

    with pytest.raises(type(failure)) as raised:
        await worker.process_ingest_job(_legacy_job())
    assert jobs.is_retryable(raised.value)
    assert legacy["puts"] == [] and legacy["posts"] == []


@pytest.mark.parametrize(
    ("status", "code", "error"),
    [
        (413, "file_too_large", "TerminalError"),
        (422, "storage_quota_exceeded", "TerminalError"),
        (422, "convert_invalid", "TerminalError"),
        (401, "", "RetryableError"),
        (500, "", "RetryableError"),
        (503, "object_unavailable", "RetryableError"),
    ],
)
async def test_a_refused_conversion_handoff_is_final_and_a_gateway_fault_retries(
    legacy, status, code, error
):
    from pipeline import jobs

    legacy["answer"] = (status, {"code": code} if code else {})

    with pytest.raises(getattr(jobs, error), match=code or str(status)):
        await worker.process_ingest_job(_legacy_job())
    assert legacy["closed"] == []


def _out_of_time(*_a):
    raise worker.images.OutOfTime("picture 4")


def _refused(*_a):
    raise worker.image_check.Refused("office_image_invalid", "an EMF picture")


@pytest.mark.parametrize(
    ("target", "failure", "message"),
    [
        (
            "parser_client.convert_legacy",
            parser_client.ParserUnreadableError("password-protected"),
            "cannot be converted: password-protected",
        ),
        (
            "parser_client.convert_legacy",
            parser_client.ParserFormatMismatchError("not a .doc document"),
            "not a .doc document",
        ),
        (
            "parser_client.convert_legacy",
            parser_client.ParserHardTimeoutError("too slow"),
            "terminal parser resource limit",
        ),
        (
            "parser_client.convert_legacy",
            parser_client.ParserOOMError("out of memory"),
            "terminal parser resource limit",
        ),
        (
            # A crashed parse child, a 5xx, no answer in time, an empty file.
            "parser_client.convert_legacy",
            parser_client.ParserConversionError("remote conversion 503: child died"),
            "conversion failed: remote conversion 503",
        ),
        ("import_stage.office_pictures", _out_of_time, "took too long"),
        ("import_stage.office_pictures", _refused, "an EMF picture"),
    ],
)
async def test_a_failed_conversion_fails_the_file_for_good(
    legacy, monkeypatch, target, failure, message
):
    from pipeline.jobs import TerminalError

    def fails(*args, **_kwargs):
        if isinstance(failure, Exception):
            raise failure
        failure(*args)

    module, name = target.split(".")
    monkeypatch.setattr(getattr(worker, module), name, fails)

    with pytest.raises(TerminalError, match=message):
        await worker.process_ingest_job(_legacy_job())
    assert legacy["puts"] == [] and legacy["posts"] == []


async def test_a_conversion_waits_for_parser_capacity_as_a_parse_does(
    legacy, monkeypatch
):
    from pipeline.jobs import CapacityWait

    yielded: list[str] = []

    def full(**_kwargs):
        raise parser_client.ParserCapacityError("parser document queue is full")

    monkeypatch.setattr(worker.parser_client, "convert_legacy", full)
    monkeypatch.setattr(
        worker, "_yield_for_capacity", lambda job, *_a, **_k: yielded.append(job["id"])
    )

    with pytest.raises(CapacityWait):
        await worker.process_ingest_job(_legacy_job())
    assert yielded == ["job_convert"] and legacy["posts"] == []


@pytest.mark.parametrize(
    ("job", "message"),
    [
        (_legacy_job("ingest"), "a legacy conversion is a parse job"),
        (_legacy_job(imageMaxBytes=None), "names no picture cap"),
    ],
)
async def test_a_legacy_conversion_needs_a_parse_job_and_a_picture_cap(
    legacy, job, message
):
    from pipeline.jobs import TerminalError

    with pytest.raises(TerminalError, match=message):
        await worker.process_ingest_job(job)
    assert legacy["converted"] == []


async def test_a_terminal_conversion_failure_ends_the_file_failed(monkeypatch):
    from pipeline.jobs import TerminalError

    failed: list[dict] = []
    monkeypatch.setattr(worker, "_require_current_source", lambda *_a: None)
    monkeypatch.setattr(worker, "_record_parse_attempt", lambda *_a, **_k: None)
    monkeypatch.setattr(worker, "_read_name", lambda *_a: "notes.doc")
    monkeypatch.setattr(worker.obs, "capture_error", lambda *_a, **_k: None)
    monkeypatch.setattr(worker.progress, "publish", lambda *_a, **_k: None)
    monkeypatch.setattr(worker, "_cleanup_payload_source", lambda _p: None)
    monkeypatch.setattr(worker, "_requeue", lambda *_a, **_k: failed.append({}))
    monkeypatch.setattr(
        worker, "_finish_fail", lambda **kwargs: failed.append(kwargs) or False
    )

    await worker._handle_job_failure(
        _legacy_job(), TerminalError("this file cannot be converted: damaged")
    )

    (failure,) = failed
    assert (failure["file_id"], failure["job_id"]) == ("f_1", "job_convert")
    assert failure["attempt"] == 2 and failure["reservation_id"] == "cr_1"
    assert failure["error"] == "this file cannot be converted: damaged"


@pytest.mark.parametrize("converted", [True, False])
async def test_a_lost_handoff_answer_leaves_a_converted_job_to_the_gateway(
    monkeypatch, converted
):
    """The gateway swapped the file in but its answer never arrived: the
    source has moved, by this job's own conversion. The job is done and its
    reservation the ordinary parse's, so nothing is written; a source another
    change replaced is superseded as ever."""
    from pipeline.jobs import RetryableError

    superseded: list[str] = []
    cleaned: list[dict] = []

    def moved(*_a):
        raise worker.db.SourceSupersededError("superseded by a newer revision")

    def never(*_a, **_k):
        raise AssertionError("a converted job was requeued or failed")

    monkeypatch.setattr(worker, "_require_current_source", moved)
    monkeypatch.setattr(worker, "_close_converted", lambda _job_id: converted)
    monkeypatch.setattr(worker, "_record_parse_attempt", lambda *_a, **_k: None)
    monkeypatch.setattr(worker, "_cleanup_payload_source", cleaned.append)
    monkeypatch.setattr(worker, "_requeue", never)
    monkeypatch.setattr(worker, "_notify_ingest_terminal", never)
    monkeypatch.setattr(
        worker, "_finish_superseded", lambda job_id, *_a: superseded.append(job_id)
    )
    job = _legacy_job()

    await worker._handle_job_failure(job, RetryableError("gateway request failed"))

    assert superseded == ([] if converted else ["job_convert"])
    assert cleaned == [job["payload"]]


def test_a_converted_job_closes_only_its_attempt_record(monkeypatch):
    """Once the gateway has finished the job the worker closes its own attempt
    record and leaves the job row alone; before that it writes nothing."""
    executed: list[str] = []
    closed: list[dict] = []

    class Cursor(_Conn):
        done = True

        def execute(self, query, params):
            executed.append(query)
            assert params == ("job_convert",)

        def fetchone(self):
            return (1,) if self.done else None

    monkeypatch.setattr(worker.db, "connect", Cursor)
    monkeypatch.setattr(
        worker.db, "finish_job_attempt", lambda _cur, **kwargs: closed.append(kwargs)
    )
    monkeypatch.setattr(worker.telemetry, "current_attempt_id", lambda: 41)

    assert worker._close_converted("job_convert") is True
    assert executed == ["SELECT 1 FROM jobs WHERE id=%s AND status='done'"]
    assert [(c["attempt_id"], c["outcome"]) for c in closed] == [(41, "succeeded")]

    Cursor.done = False
    assert worker._close_converted("job_convert") is False
    assert len(closed) == 1
