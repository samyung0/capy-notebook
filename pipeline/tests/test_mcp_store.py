"""The MCP tools' store queries against the real schema (todo-mcp.md §5 rows
3 and 12, §8): who uploaded each file and wrote each note, which notes have
saved edits the index does not hold yet, and which assets are a quiz's own."""

from __future__ import annotations

import secrets

import psycopg
import pytest

from pipeline.retrieval import store

pytestmark = pytest.mark.integration


async def test_item_authors_and_unindexed_notes(_test_infra):
    def new(prefix: str) -> str:
        return f"{prefix}_{secrets.token_hex(6)}"

    ada, ben, ws = new("u"), new("u"), new("ws")
    uploaded, orphan, dirty, clean = new("f"), new("f"), new("m"), new("m")
    with psycopg.connect(_test_infra, autocommit=True) as conn:
        for user, name in ((ada, "Ada"), (ben, "Ben")):
            conn.execute(
                "INSERT INTO users (id, name, email) VALUES (%s, %s, %s)",
                (user, name, f"{user}@capynotebook.test"),
            )
        conn.execute(
            "INSERT INTO workspaces (id, user_id, name) VALUES (%s, %s, 'Bio')",
            (ws, ada),
        )
        # Ben uploaded one file; the other's uploader account is gone.
        conn.execute(
            "INSERT INTO files (id, workspace_id, user_id, created_by, name, kind) "
            "VALUES (%s, %s, %s, %s, 'a.pdf', 'pdf'), (%s, %s, %s, NULL, 'b.pdf', 'pdf')",
            (uploaded, ws, ben, ben, orphan, ws, ada),
        )
        conn.execute(
            "INSERT INTO materials (id, workspace_id, owner_user_id, created_by, kind, title, "
            "index_dirty_at) VALUES (%s, %s, %s, %s, 'note', 'Dirty', now()), "
            "(%s, %s, %s, %s, 'note', 'Clean', NULL)",
            (dirty, ws, ada, ada, clean, ws, ada, ada),
        )
    try:
        authors = await store.item_authors([uploaded, orphan], [dirty, clean])
        assert authors == {
            uploaded: {"id": ben, "name": "Ben"},
            dirty: {"id": ada, "name": "Ada"},
            clean: {"id": ada, "name": "Ada"},
        }
        assert await store.unindexed_items([uploaded], [dirty, clean]) == {dirty}
    finally:
        with psycopg.connect(_test_infra, autocommit=True) as conn:
            conn.execute("DELETE FROM workspaces WHERE id = %s", (ws,))
            conn.execute("DELETE FROM users WHERE id = ANY(%s)", ([ada, ben],))


async def test_material_asset_ids_names_the_materials_ready_assets(
    _test_infra,
):
    def new(prefix: str) -> str:
        return f"{prefix}_{secrets.token_hex(6)}"

    ada, ws, quiz, other = new("u"), new("ws"), new("m"), new("m")
    own, pending, trashed, foreign, cover = (
        new("ea"),
        new("ea"),
        new("ea"),
        new("ea"),
        new("ea"),
    )
    with psycopg.connect(_test_infra, autocommit=True) as conn:
        conn.execute(
            "INSERT INTO users (id, name, email) VALUES (%s, 'Ada', %s)",
            (ada, f"{ada}@capynotebook.test"),
        )
        conn.execute(
            "INSERT INTO workspaces (id, user_id, name) VALUES (%s, %s, 'Bio')",
            (ws, ada),
        )
        conn.execute(
            "INSERT INTO materials (id, workspace_id, owner_user_id, created_by, kind, title) "
            "VALUES (%s, %s, %s, %s, 'quiz', 'Quiz'), (%s, %s, %s, %s, 'quiz', 'Other')",
            (quiz, ws, ada, ada, other, ws, ada, ada),
        )
        for asset, material, purpose, status, trashed_at in (
            (own, quiz, "image", "ready", None),
            (pending, quiz, "image", "pending", None),
            (trashed, quiz, "image", "ready", "2026-12-01"),
            (foreign, other, "image", "ready", None),
            # The quiz's cover image is no question image.
            (cover, quiz, "cover", "ready", None),
        ):
            conn.execute(
                "INSERT INTO editor_assets (id, workspace_id, material_id, user_id, name, "
                "purpose, object_path, content_type, size_bytes, status, completed_at, "
                "trashed_at) VALUES (%s, %s, %s, %s, 'a.png', %s, %s, 'image/png', 10, "
                "%s, CASE WHEN %s = 'ready' THEN now() END, %s)",
                (
                    asset,
                    ws,
                    material,
                    ada,
                    purpose,
                    f"assets/{asset}",
                    status,
                    status,
                    trashed_at,
                ),
            )
    try:
        ids = [own, pending, trashed, foreign, cover, "ea_missing"]
        assert await store.material_asset_ids(quiz, ids) == {own, trashed}
        assert await store.material_asset_ids(quiz, []) == set()
    finally:
        with psycopg.connect(_test_infra, autocommit=True) as conn:
            conn.execute("DELETE FROM workspaces WHERE id = %s", (ws,))
            conn.execute("DELETE FROM users WHERE id = %s", (ada,))


async def test_embedded_parents_names_each_items_note(_test_infra):
    def new(prefix: str) -> str:
        return f"{prefix}_{secrets.token_hex(6)}"

    ada, ws, note, embedded, alone = new("u"), new("ws"), new("m"), new("m"), new("m")
    with psycopg.connect(_test_infra, autocommit=True) as conn:
        conn.execute(
            "INSERT INTO users (id, name, email) VALUES (%s, 'Ada', %s)",
            (ada, f"{ada}@capynotebook.test"),
        )
        conn.execute(
            "INSERT INTO workspaces (id, user_id, name) VALUES (%s, %s, 'Bio')",
            (ws, ada),
        )
        conn.execute(
            "INSERT INTO materials (id, workspace_id, owner_user_id, created_by, kind, title) "
            "VALUES (%s, %s, %s, %s, 'note', 'Cell notes'), "
            "(%s, %s, %s, %s, 'flashcards', 'Terms')",
            (note, ws, ada, ada, alone, ws, ada, ada),
        )
        conn.execute(
            "INSERT INTO materials (id, workspace_id, owner_user_id, created_by, kind, title, "
            "privacy, parent_material_id) VALUES (%s, %s, %s, %s, 'flashcards', %s, 'private', %s)",
            (embedded, ws, ada, ada, "5c389291-ae0e-411d-981f-093a381683a4", note),
        )
    try:
        assert await store.embedded_parents([embedded, alone, note]) == {
            embedded: {"id": note, "title": "Cell notes"}
        }
    finally:
        with psycopg.connect(_test_infra, autocommit=True) as conn:
            conn.execute("DELETE FROM workspaces WHERE id = %s", (ws,))
            conn.execute("DELETE FROM users WHERE id = %s", (ada,))
