package store

import (
	"context"
	"testing"

	"github.com/samyung0/capy-notebook/server/internal/testdb"
	"github.com/samyung0/capy-notebook/server/migrations"
)

func TestMigrationFilesAreNumbered(t *testing.T) {
	names, err := listMigrationFiles()
	if err != nil {
		t.Fatal(err)
	}
	if len(names) == 0 {
		t.Fatal("no numbered migration files embedded")
	}
	for _, name := range names {
		if !migrationFileName.MatchString(name) {
			t.Fatalf("embedded migration %q is not numbered", name)
		}
		if name == "dev_seed.sql" {
			t.Fatal("dev_seed.sql must not be a numbered migration")
		}
	}
}

func TestShouldApplyDevSeed(t *testing.T) {
	if !ShouldApplyDevSeed("development") {
		t.Fatal("local/dev must seed")
	}
	if ShouldApplyDevSeed("production") || ShouldApplyDevSeed("e2e") || ShouldApplyDevSeed("") {
		t.Fatal("prod, e2e and a missing APP_ENV must not seed")
	}
}

func openMigrateTestStore(t *testing.T) *Store {
	t.Helper()
	dsn := testdb.URL(t)
	ctx := context.Background()
	s, err := Open(ctx, dsn)
	if err != nil {
		t.Fatalf("connect: %v", err)
	}
	t.Cleanup(s.Close)
	return s
}

func TestMigrateIsApplyOnce(t *testing.T) {
	s := openMigrateTestStore(t)
	ctx := context.Background()
	if err := s.Migrate(ctx); err != nil {
		t.Fatalf("first migrate: %v", err)
	}
	if err := s.Migrate(ctx); err != nil {
		t.Fatalf("second migrate: %v", err)
	}
	status, err := s.MigrationStatus(ctx)
	if err != nil {
		t.Fatal(err)
	}
	applied := 0
	for _, row := range status {
		if row.Applied {
			applied++
		}
	}
	var n int
	if err := s.pool.QueryRow(ctx, `SELECT count(*) FROM schema_migrations`).Scan(&n); err != nil {
		t.Fatal(err)
	}
	if n != applied {
		t.Fatalf("schema_migrations rows = %d, want %d", n, applied)
	}
}

func TestWorkspaceVectorIndexes(t *testing.T) {
	s := openMigrateTestStore(t)
	ctx := context.Background()
	if err := s.Migrate(ctx); err != nil {
		t.Fatal(err)
	}
	var scoped, graph bool
	if err := s.pool.QueryRow(ctx, `SELECT
		bool_or(i.indexrelid='rag_chunk_vectors_2560_content_idx'::regclass AND i.indisvalid),
		bool_or(am.amname='hnsw')
		FROM pg_index i
		JOIN pg_class c ON c.oid=i.indexrelid
		JOIN pg_am am ON am.oid=c.relam
		WHERE i.indrelid='rag_chunk_vectors_2560'::regclass`).Scan(&scoped, &graph); err != nil {
		t.Fatal(err)
	}
	if !scoped || graph {
		t.Fatalf("content lookup = %t, global HNSW = %t", scoped, graph)
	}
}

func TestApplyDevSeedMatchesSchemaInvariants(t *testing.T) {
	s := openMigrateTestStore(t)
	ctx := context.Background()
	if err := s.Migrate(ctx); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	if err := s.ApplyDevSeed(ctx); err != nil {
		t.Fatalf("first seed: %v", err)
	}
	if err := s.ApplyDevSeed(ctx); err != nil {
		t.Fatalf("second seed: %v", err)
	}
	var privacy Privacy
	if err := s.pool.QueryRow(ctx, `SELECT privacy FROM materials WHERE id='qz_3'`).Scan(&privacy); err != nil {
		t.Fatal(err)
	}
	if privacy != PrivacyPrivate {
		t.Fatalf("workspace seed material privacy=%q, want private", privacy)
	}
}

func TestMigrateRejectsEditedChecksum(t *testing.T) {
	s := openMigrateTestStore(t)
	ctx := context.Background()
	if err := s.Migrate(ctx); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	files, err := listMigrationFiles()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		for _, name := range files {
			body, readErr := migrations.FS.ReadFile(name)
			if readErr != nil {
				t.Errorf("restore read %s: %v", name, readErr)
				continue
			}
			if _, err := s.pool.Exec(ctx,
				`UPDATE schema_migrations SET checksum=$2 WHERE filename=$1`,
				name, checksumSQL(body),
			); err != nil {
				t.Errorf("restore %s: %v", name, err)
			}
		}
	})
	if _, err := s.pool.Exec(ctx, `UPDATE schema_migrations SET checksum='deadbeef'`); err != nil {
		t.Fatal(err)
	}
	if err := s.Migrate(ctx); err == nil {
		t.Fatal("expected checksum mismatch")
	}
}

// The page-rate, VLM page-rate and audio-rate files are the forward migrations
// that write seed state; re-applying their bodies must leave the database as
// it is.
func TestForwardSeedMigrationsAreRerunnable(t *testing.T) {
	s := openMigrateTestStore(t)
	ctx := context.Background()
	if err := s.Migrate(ctx); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	for _, name := range []string{"0008_parse_page_rates.sql", "0084_vlm_ingest_page.sql", "0111_audio_transcription.sql"} {
		body, err := migrations.FS.ReadFile(name)
		if err != nil {
			t.Fatal(err)
		}
		tx, err := s.pool.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := tx.Exec(ctx, string(body)); err != nil {
			t.Fatalf("re-apply %s: %v", name, err)
		}
		if err := tx.Commit(ctx); err != nil {
			t.Fatal(err)
		}
	}
	for key, want := range map[string]int{"digital_parse_page": 2, "vlm_ingest_page": 1} {
		var version int
		var micros int64
		err := s.pool.QueryRow(ctx,
			`SELECT version, credit_micros_per_unit FROM resource_credit_rates WHERE resource_key=$1 AND active`, key,
		).Scan(&version, &micros)
		if err != nil {
			t.Fatalf("%s: exactly one active row expected: %v", key, err)
		}
		if version != want || micros != 1_000_000 {
			t.Fatalf("%s active row = v%d %d micros, want v%d 1000000", key, version, micros, want)
		}
	}
	// One credit a minute for both audio keys; uploads at version 2, since
	// 0001's version 1 had another price.
	for key, want := range map[string]int{"audio_transcription_second": 2, "voice_input_second": 1} {
		var version int
		var micros int64
		if err := s.pool.QueryRow(ctx,
			`SELECT version, credit_micros_per_unit FROM resource_credit_rates WHERE resource_key=$1 AND active`, key,
		).Scan(&version, &micros); err != nil || version != want || micros != 16_667 {
			t.Fatalf("%s active rate = v%d %d (%v), want v%d 16667", key, version, micros, err, want)
		}
	}
	var captionActive int
	if err := s.pool.QueryRow(ctx,
		`SELECT count(*) FROM resource_credit_rates WHERE resource_key='figure_caption_call' AND active`,
	).Scan(&captionActive); err != nil {
		t.Fatal(err)
	}
	if captionActive != 0 {
		t.Fatalf("figure_caption_call still active")
	}
}
