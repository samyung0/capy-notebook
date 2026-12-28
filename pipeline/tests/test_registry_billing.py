from __future__ import annotations

import asyncio

import pytest

from pipeline import plan_limits
from pipeline.ingest import worker
from pipeline.registry import (
    JobPins,
    ModelConfig,
    RegistryError,
    Slot,
    credits_for_tokens,
    embedding_spec,
    registry,
    resolve_pinned,
    set_job_pins,
)
from pipeline.retrieval import models as retrieval_models
from pipeline.store import db


def _spec(**overrides) -> ModelConfig:
    base = {
        "version": 1,
        "provider_name": "DeepSeek",
        "model_name": "Flash",
        "provider_slug": "deepseek",
        "model_slug": "flash",
        "slots": ("chat", "editor", "ingest"),
        "micros_per_input_token": 250,
        "micros_per_output_token": 1000,
    }
    base.update(overrides)
    return ModelConfig(**base)


def test_credits_for_tokens_keeps_zeros():
    spec = _spec(micros_per_input_token=0, micros_per_output_token=0)
    assert credits_for_tokens(spec, "llm", 1000, 1000) == 0
    embed = _spec(
        provider_slug="deepinfra",
        model_slug="Qwen/Qwen3-Embedding-4B",
        slots=("retrieval",),
        micros_per_input_token=0,
        micros_per_output_token=0,
    )
    assert credits_for_tokens(embed, "embedding", 1000, 0) == 0


def test_embedding_credits_ignore_cached_rate():
    embed = _spec(
        provider_slug="deepinfra",
        model_slug="Qwen/Qwen3-Embedding-4B",
        slots=("retrieval",),
        micros_per_input_token=10,
        micros_per_cached_input_token=1,
    )
    assert credits_for_tokens(embed, "embedding", 1000, 0, 400) == 1000 * 10


def test_credits_discount_only_valid_cache_reads():
    flash = _spec(micros_per_cached_input_token=25)
    full = credits_for_tokens(flash, "llm", 1000, 100)
    discounted = credits_for_tokens(flash, "llm", 1000, 100, 200)
    assert discounted == 800 * 250 + 200 * 25 + 100 * 1000
    assert discounted < full
    assert credits_for_tokens(flash, "llm", 1000, 0, 5000) == 1000 * 250


def test_credits_differ_by_model():
    flash = _spec()
    pro = _spec(
        model_slug="pro",
        micros_per_input_token=775,
        micros_per_output_token=3100,
    )
    assert credits_for_tokens(pro, "llm", 1000, 1000) > credits_for_tokens(
        flash, "llm", 1000, 1000
    )


def test_get_never_falls_back_to_default(monkeypatch):
    def boom(_provider_slug, _model_slug, _version):
        raise RegistryError("missing")

    monkeypatch.setattr(registry, "_load", boom)
    with registry._lock:
        registry._by_pin.clear()
    with pytest.raises(RegistryError, match="missing"):
        registry.get("deepseek", "flash", 99)


def test_chat_pin_does_not_fall_back(monkeypatch):
    monkeypatch.setattr(
        "pipeline.registry.registry.default",
        lambda _slot: (_ for _ in ()).throw(AssertionError("default used")),
    )
    with pytest.raises(RegistryError, match="missing pin"):
        resolve_pinned(None, None, None, Slot.CHAT)


def test_model_string_does_not_create_a_bootstrap_config():
    with pytest.raises(RegistryError, match="pinned ModelConfig"):
        retrieval_models._as_spec("deepseek-v4-flash")  # type: ignore[arg-type]


@pytest.mark.parametrize("slot", [Slot.INGEST, Slot.RETRIEVAL, Slot.CAPTIONING])
def test_no_slot_resolves_its_own_default(monkeypatch, slot):
    """Ingest, retrieval and captioning used to fall back to the live default
    when handed no pin, which is how an ingest job could run on a model nobody
    had priced and write vectors into a space nobody had chosen. Strictness here
    is what forces the choice back onto the caller that pays for it."""
    monkeypatch.setattr(
        "pipeline.registry.registry.default",
        lambda _slot: (_ for _ in ()).throw(AssertionError("default used")),
    )
    with pytest.raises(RegistryError, match="missing pin"):
        resolve_pinned(None, None, None, slot)


def test_job_pins_keep_embedding_after_default_would_move():
    pinned = _spec(
        provider_slug="deepinfra",
        slots=("retrieval",),
        model_slug="old-embed-id",
    )
    set_job_pins(JobPins(embedding=pinned))
    try:
        got = embedding_spec()
        assert got.provider_slug == "deepinfra"
        assert got.litellm_model_id == "old-embed-id"
    finally:
        set_job_pins(None)


class _Conn:
    def execute(self, query, params):
        assert query.startswith("UPDATE files SET ever_parsed_successfully=true")

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False

    def cursor(self):
        return self

    def commit(self):
        return None


def test_claim_gating_matrix(monkeypatch):
    state = {
        "owner_ok": True,
        "actor_ok": True,
        "owner": "u_owner",
    }

    monkeypatch.setattr(db, "connect", lambda: _Conn())
    monkeypatch.setattr(db, "ingest_accounts_active", lambda *_args: True)
    monkeypatch.setattr(db, "file_owner_user_id", lambda _cur, _fid: state["owner"])
    monkeypatch.setattr(
        db,
        "account_allows_ingest",
        lambda _cur, uid: state["owner_ok"] if uid == "u_owner" else False,
    )
    monkeypatch.setattr(
        db,
        "actor_has_credits",
        lambda _cur, uid: state["actor_ok"] if uid == "u_actor" else False,
    )

    payload = {"actorUserId": "u_actor"}
    assert worker._account_allows_ingest("f_1", payload, True) is True
    assert worker._account_allows_ingest("f_1", {}, True) is False

    state["owner_ok"] = False
    assert worker._account_allows_ingest("f_1", payload, True) is False

    state["owner_ok"] = True
    state["actor_ok"] = False
    assert worker._account_allows_ingest("f_1", payload, True) is False
    # An admitted job finishes even after its own parse exhausted the actor.
    assert worker._account_allows_ingest("f_1", payload, False) is True
    # A maintenance republish spends no credits; an owner-paid refresh does.
    system = {**payload, "paidBy": "system"}
    assert worker._account_allows_ingest("f_1", system, True) is True
    platform = {**payload, "paidBy": "platform"}
    assert worker._account_allows_ingest("f_1", platform, True) is False
    # It skips the owner's storage too; lifecycle stays in ingest_accounts_active.
    state["owner_ok"] = False
    assert worker._account_allows_ingest("f_1", system, True) is True
    state["owner_ok"] = True

    state["actor_ok"] = True
    assert worker._account_allows_ingest("f_1", payload, True) is True


def test_credits_gate_only_the_first_claim():
    assert worker._first_claim({"attempts": 1}, {}) is True
    assert worker._first_claim({"attempts": 2}, {}) is False
    assert worker._first_claim({"attempts": 1}, {"parseJobId": "job_1"}) is False
    # A busy-provider re-pend hands the attempt back but keeps its admission.
    assert worker._first_claim({"attempts": 1, "provider_waits": 1}, {}) is False


def test_restored_parse_usage_round_trips():
    # Runs in its own task context so the accumulator does not leak into
    # later tests in this process.
    async def run():
        worker.obs.start_usage()
        worker.obs.record_parse_usage(
            pages=3,
            ocr_pages=1,
            cpu_milliseconds=10,
            elapsed_milliseconds=20,
            slices=2,
            method="fast",
            source_format="pdf",
            receipt_id="fp-2",
        )
        taken = worker.obs.take_parse_usage()
        worker.obs.restore_parse_usage(taken)
        return taken, worker.obs.take_parse_usage()

    taken, restored = asyncio.run(run())
    assert restored == taken


def test_parse_usage_outside_an_attempt_fails_loudly():
    async def run():
        return await asyncio.to_thread(
            worker.obs.record_parse_usage,
            pages=1,
            ocr_pages=0,
            cpu_milliseconds=0,
            elapsed_milliseconds=0,
        )

    with pytest.raises(RuntimeError, match="outside an attempt"):
        asyncio.run(run())


def test_parse_usage_recorded_in_a_worker_thread_reaches_the_coroutine():
    async def run():
        worker.obs.start_usage()
        await asyncio.to_thread(
            worker.obs.record_parse_usage,
            pages=40,
            ocr_pages=14,
            cpu_milliseconds=1,
            elapsed_milliseconds=1,
            receipt_id="fp-1",
        )
        # The handoff takes the usage from another thread, like the worker does.
        first = await asyncio.to_thread(worker.obs.take_parse_usage)
        return first, await asyncio.to_thread(worker.obs.take_parse_usage)

    usage, second = asyncio.run(run())
    assert (usage.pages, usage.ocr_pages, usage.receipt_id) == (40, 14, "fp-1")
    # One attempt cannot be charged twice: the take reset the shared object.
    assert second.is_empty()


def test_superseded_worker_closes_exact_attempt_after_job_is_terminal(monkeypatch):
    finished: list[dict] = []
    closed: list[str] = []
    monkeypatch.setattr(db, "connect", lambda: _Conn())
    monkeypatch.setattr(worker, "_lost_claim", lambda *_a, **_k: True)
    monkeypatch.setattr(
        db,
        "finish_job_attempt",
        lambda _cur, **values: finished.append(values),
    )
    monkeypatch.setattr(
        db,
        "close_credit_reservation",
        lambda _cur, reservation_id: closed.append(reservation_id),
    )

    token = worker.telemetry.begin_job(
        {"id": "job_superseded", "attemptId": 42, "attempts": 1}
    )
    try:
        worker._finish_superseded("job_superseded", 1, "cr_superseded")
    finally:
        worker.telemetry.reset_job(token)

    assert finished[0]["attempt_id"] == 42
    assert finished[0]["outcome"] == "superseded"
    assert closed == ["cr_superseded"]


def test_plan_limit_catalog_uses_seeded_product_values():
    catalog = plan_limits._catalog_from_rows(
        [
            ("free", 100_000_000, 1_000_000_000, 10 << 20, None, 100, 20),
            ("pro", 1_000_000_000, 20_000_000_000, 30 << 20, None, 100, 20),
        ]
    )
    assert catalog.free.storage_bytes == 100_000_000
    assert catalog.pro.storage_bytes == 1_000_000_000
    assert catalog.free.owned_workspaces is None


def test_plan_limit_catalog_takes_the_internal_plan_where_its_row_exists():
    free = ("free", 100_000_000, 300_000_000, 10 << 20, 10, 100, 20)
    pro = ("pro", 1_000_000_000, 10_000_000_000, 30 << 20, 50, 100, 20)
    internal = ("internal", 20_000_000_000, 10_000_000_000, 30 << 20, 500, 500, 20)
    catalog = plan_limits._catalog_from_rows([free, internal, pro])
    assert catalog.for_tier("internal").storage_bytes == 20_000_000_000
    with pytest.raises(RuntimeError, match="unknown plan tier"):
        plan_limits._catalog_from_rows([free, pro]).for_tier("internal")


def test_ingest_closes_the_actor_reservation_after_page_billing(monkeypatch):
    billed = []

    def record(_cur, **kwargs):
        billed.append(kwargs)

    monkeypatch.setattr(db, "connect", lambda: _Conn())
    monkeypatch.setattr(db, "record_usage_event", record)
    monkeypatch.setattr(db, "workspace_owner_user_id", lambda _cur, _ws: "u_owner")
    monkeypatch.setattr(worker, "_lost_claim", lambda *_a, **_k: False)
    monkeypatch.setattr(db, "set_file_status", lambda *_a, **_k: None)
    monkeypatch.setattr(db, "set_file_indexed", lambda *_a, **_k: None)
    monkeypatch.setattr(db, "set_job", lambda *_a, **_k: None)
    monkeypatch.setattr(db, "ingest_accounts_active", lambda *_a, **_k: True)

    worker.obs.start_usage()
    worker.obs.record_parse_usage(
        pages=2,
        ocr_pages=1,
        cpu_milliseconds=1250,
        elapsed_milliseconds=2100,
    )
    monkeypatch.setattr(worker.obs, "trace_id", lambda: "t")
    monkeypatch.setattr(
        worker.registry,
        "ingest_spec",
        lambda: _spec(),
    )
    monkeypatch.setattr(
        worker.registry,
        "embedding_spec",
        lambda: _spec(
            provider_slug="deepinfra",
            model_slug="Qwen/Qwen3-Embedding-4B",
            slots=("retrieval",),
        ),
    )
    monkeypatch.setattr(
        worker.registry,
        "captioning_spec",
        lambda: _spec(
            provider_slug="zai",
            model_slug="glm-5.3-flash",
            slots=("captioning",),
        ),
    )

    settled: list[str] = []
    monkeypatch.setattr(
        db, "settle_credit_reservation", lambda _cur, rid: settled.append(rid)
    )
    token = worker._resource_rates.set(
        {
            worker._RESOURCE_DIGITAL_PAGE: {
                "version": 1,
                "creditMicrosPerUnit": 31_000_000,
            },
            worker._RESOURCE_VLM_PAGE: {
                "version": 1,
                "creditMicrosPerUnit": 52_000_000,
            },
        }
    )
    try:
        worker._finish_ok(
            "f_1",
            "job_1",
            attempt=1,
            actor_user_id="u_actor",
            workspace_id="ws_1",
            reservation_id="cr_1",
        )
    finally:
        worker._resource_rates.reset(token)
    assert billed and billed[0]["actor_user_id"] == "u_actor"
    assert billed[0]["reservation_id"] == "cr_1"
    assert billed[0]["kind"] == "parse"
    assert billed[0]["unit"] == "pages"
    assert billed[0]["units"] == 2
    assert billed[0]["parse_ocr_pages"] == 1
    assert billed[0]["parse_cpu_milliseconds"] == 1250
    # The text-less page is charged when the VLM reads it, not by the parse.
    assert billed[0]["credit_micros"] == 31_000_000
    assert billed[0]["idempotency_key"] == "parse:job_1:1"
    assert settled == ["cr_1"]


def test_parser_receipt_uses_fingerprint_idempotency(monkeypatch):
    billed = []
    monkeypatch.setattr(
        db, "record_usage_event", lambda _cur, **kwargs: billed.append(kwargs)
    )
    token = worker._resource_rates.set(
        {
            worker._RESOURCE_DIGITAL_PAGE: {
                "version": 1,
                "creditMicrosPerUnit": 31_000_000,
            },
            worker._RESOURCE_VLM_PAGE: {
                "version": 1,
                "creditMicrosPerUnit": 52_000_000,
            },
        }
    )
    try:
        worker._record_parse_usage_tx(
            None,
            usage=worker.obs.ParseUsage(pages=1, receipt_id="fingerprint-1"),
            file_id="f_1",
            workspace_id="ws_1",
            actor_user_id="u_1",
            reservation_id="cr_1",
            job_id="job_1",
            attempt=2,
            outcome="succeeded",
            charged=True,
        )
    finally:
        worker._resource_rates.reset(token)

    assert billed[0]["idempotency_key"] == "parse-receipt:fingerprint-1:job_1"
    assert billed[0]["metadata"]["parseReceiptId"] == "fingerprint-1"


def test_finish_fail_closes_reservation_from_recorded_spend(monkeypatch):
    closed: list[str] = []
    monkeypatch.setattr(db, "connect", lambda: _Conn())
    monkeypatch.setattr(worker, "_lost_claim", lambda *_a, **_k: False)
    monkeypatch.setattr(db, "set_file_status", lambda *_a, **_k: None)
    monkeypatch.setattr(db, "set_file_indexed_as_served", lambda *_a, **_k: None)
    monkeypatch.setattr(db, "set_job", lambda *_a, **_k: None)
    monkeypatch.setattr(
        db, "close_credit_reservation", lambda _cur, rid: closed.append(rid)
    )
    worker._finish_fail("f_1", "j_1", "boom", 1, "cr_fail")
    assert closed == ["cr_fail"]


def test_parse_charges_only_text_layer_pages():
    assert db.credits_for_parse_pages(1, 0, digital_rate=31_000_000) == 31_000_000
    assert db.credits_for_parse_pages(1, 1, digital_rate=31_000_000) == 0
    assert db.credits_for_parse_pages(3, 1, digital_rate=31_000_000) == 62_000_000


def test_missing_parts_end_the_file_failed_with_its_content_indexed(monkeypatch):
    calls: list[tuple] = []
    monkeypatch.setattr(db, "connect", lambda: _Conn())
    monkeypatch.setattr(db, "source_refresh_for", lambda _file_id: None)
    monkeypatch.setattr(worker, "_lost_claim", lambda *_a, **_k: False)
    monkeypatch.setattr(db, "ingest_accounts_active", lambda *_a, **_k: True)
    monkeypatch.setattr(db, "settle_credit_reservation", lambda *_a: None)
    monkeypatch.setattr(db, "finish_job_attempt", lambda *_a, **_k: None)
    monkeypatch.setattr(
        db, "set_file_status", lambda _cur, _f, status: calls.append(("status", status))
    )
    monkeypatch.setattr(
        db, "set_file_indexed", lambda _cur, _f, ok: calls.append(("indexed", ok))
    )
    monkeypatch.setattr(
        db,
        "set_job",
        lambda _cur, _j, status, error=None: calls.append((status, error)),
    )
    worker.obs.start_usage()
    missing = worker.Missing(summary="file summary failed: 503", pages=(4, 9))
    assert worker._finish_ok("f_1", "job_1", missing=missing)
    assert ("status", "failed") in calls and ("indexed", True) in calls
    assert (
        "done",
        (
            "summary pending (file summary failed: 503); 2 pages could not be read "
            "(p. 4, 9); retry processing fills them in"
        ),
    ) in calls
