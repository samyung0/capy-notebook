"""The MCP reads' store queries against the real schema (todo-mcp.md §5 row 3,
§8): who uploaded each file and wrote each note, and which notes have saved
edits the index does not hold yet."""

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
