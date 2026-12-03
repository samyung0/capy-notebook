package store

import (
	"context"
	"io/fs"
	"testing"
	"testing/fstest"

	"github.com/samyung0/capy-notebook/server/migrations"
)

// Migration 0209 turns each account's My bank questions into its default
// bank's and a class bank into a bank of the class's owner shared with the
// class to edit, dropping topics; every account, old or new, has a default.
func TestItemBanksMigrationConvertsBanks(t *testing.T) {
	ctx := context.Background()
	before, all := fstest.MapFS{}, fstest.MapFS{}
	entries, err := fs.ReadDir(migrations.FS, ".")
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range entries {
		name := entry.Name()
		if !migrationFileName.MatchString(name) || name[0] == 'B' {
			continue
		}
		body, err := migrations.FS.ReadFile(name)
		if err != nil {
			t.Fatal(err)
		}
		all[name] = &fstest.MapFile{Data: body}
		if name < "0209" {
			before[name] = all[name]
		}
	}
	pool, _ := migrationDatabase(t)
	if err := migrateWithFS(ctx, pool, before); err != nil {
		t.Fatal(err)
	}
	migrationSQL(t, pool, `INSERT INTO users (id, name, email) VALUES ('u_teacher','T','t@example.test'), ('u_learner','L','l@example.test');
		INSERT INTO workspaces (id, user_id, name) VALUES ('ws_bio','u_teacher','Biology 101');
		INSERT INTO item_bank_questions (id, user_id, question) VALUES ('bq_own','u_learner','{"id":"q1","topicIds":["t1"]}');
		INSERT INTO item_bank_questions (id, workspace_id, question) VALUES ('bq_class','ws_bio','{"id":"q2"}');`)
	if err := migrateWithFS(ctx, pool, all); err != nil {
		t.Fatal(err)
	}
	var ownDefault, topicless bool
	if err := pool.QueryRow(ctx, `SELECT b.is_default AND b.user_id='u_learner', NOT (q.question ? 'topicIds')
		FROM item_bank_questions q JOIN item_banks b ON b.id=q.bank_id WHERE q.id='bq_own'`).Scan(&ownDefault, &topicless); err != nil {
		t.Fatal(err)
	}
	var owner, name, role string
	if err := pool.QueryRow(ctx, `SELECT b.user_id, b.name, s.role
		FROM item_bank_questions q JOIN item_banks b ON b.id=q.bank_id
		JOIN item_bank_shares s ON s.bank_id=b.id AND s.workspace_id='ws_bio' WHERE q.id='bq_class'`).Scan(&owner, &name, &role); err != nil {
		t.Fatal(err)
	}
	if !ownDefault || !topicless || owner != "u_teacher" || name != "Biology 101 bank" || role != "editor" {
		t.Fatalf("own default %v, topicless %v; class bank %s %q %s", ownDefault, topicless, owner, name, role)
	}
	migrationSQL(t, pool, `INSERT INTO users (id, name, email) VALUES ('u_new','N','n@example.test')`)
	var defaults int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM item_banks WHERE is_default`).Scan(&defaults); err != nil {
		t.Fatal(err)
	}
	if defaults != 3 {
		t.Fatalf("default banks = %d, want one per account", defaults)
	}
}
