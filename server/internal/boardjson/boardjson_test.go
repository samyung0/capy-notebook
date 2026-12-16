package boardjson

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/samyung0/capy-notebook/server/internal/fieldlimits"
)

// The corpus collab and the browser convert (fixtures/board-json) passes as
// it is, stored compact and charged its gzipped size.
func TestCorpusBoardsPass(t *testing.T) {
	paths, err := filepath.Glob("../../../collaboration-rs/crates/server/fixtures/board-json/*.json")
	if err != nil || len(paths) < 2 {
		t.Fatalf("corpus: %v %v", paths, err)
	}
	for _, path := range paths {
		raw, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		board, err := Check(raw)
		if err != nil {
			t.Fatalf("%s: %v", path, err)
		}
		if strings.ContainsAny(string(board.JSON), "\n") || len(board.JSON) >= len(raw) {
			t.Fatalf("%s: not compacted", path)
		}
		if board.Bytes <= 0 || board.Bytes >= int64(len(board.JSON)) {
			t.Fatalf("%s: charged %d for %d bytes", path, board.Bytes, len(board.JSON))
		}
	}
}

// boardOf is a board of one block whose text pads it to size compact bytes.
func boardOf(size int) string {
	head, tail := `{"blocks":{"b":{"k":"`, `"}}}`
	return head + strings.Repeat("a", size-len(head)-len(tail)) + tail
}

// The cap is 525 KiB of compact JSON (Epo 2026-12-12): whitespace sent with
// it does not count.
func TestTheCapIsOnCompactJSON(t *testing.T) {
	if fieldlimits.DrawingBoardBytes != 525<<10 {
		t.Fatalf("cap %d", fieldlimits.DrawingBoardBytes)
	}
	at := boardOf(fieldlimits.DrawingBoardBytes)
	if _, err := Check([]byte(" \n" + strings.Replace(at, ":", " : ", 1))); err != nil {
		t.Fatal(err)
	}
	if _, err := Check([]byte(boardOf(fieldlimits.DrawingBoardBytes + 1))); !errors.Is(err, ErrTooBig) {
		t.Fatalf("over the cap: %v", err)
	}
}

// nested is a board whose JSON nests levels deep: the root, blocks and the
// block, then lists.
func nested(levels int) string {
	return `{"blocks":{"b":{"k":` + strings.Repeat("[", levels-3) + strings.Repeat("]", levels-3) + `}}}`
}

// A board nests as deep as collab reads (fieldlimits.DrawingBoardDepth, which
// collab's board_json.rs test parses at the edge), and no deeper.
func TestABoardNestsAsDeepAsCollabReads(t *testing.T) {
	if _, err := Check([]byte(nested(fieldlimits.DrawingBoardDepth))); err != nil {
		t.Fatalf("at the edge: %v", err)
	}
	if _, err := Check([]byte(nested(fieldlimits.DrawingBoardDepth + 1))); !errors.Is(err, ErrNotBoard) {
		t.Fatalf("past the edge: %v", err)
	}
}

func TestWhatIsNoBoardIsRefused(t *testing.T) {
	text := func(value string) string { return `{"blocks":{"b":{"k":"` + value + `"}}}` }
	for _, raw := range []string{
		`[]`, `{}`, `{"blocks":null}`, `{"blocks":{"b":1}}`, `{"blocks":{"b":null}}`,
		`{"blocks":{},"other":1}`, `{"blocks":`,
		// Text Postgres refuses is refused here rather than failing there:
		// invalid UTF-8, a NUL, and a surrogate that is not a high one
		// followed by a low one.
		text("a\xff"), text(`a\u0000`), text(`\ud800`), text(`\udc00`), text(`\ud800\u0041`),
		text(`\ud800x`), text(`\udc00\ud800`), text("\xed\xa0\x80"),
	} {
		if _, err := Check([]byte(raw)); !errors.Is(err, ErrNotBoard) {
			t.Errorf("%.40q: %v", raw, err)
		}
	}
	// A pair of surrogates is one character, and a backslash written out
	// before "u0000" is no NUL.
	for _, value := range []string{`\ud83d\ude00`, "😀", `a\\u0000`, `\\ud800`} {
		if _, err := Check([]byte(text(value))); err != nil {
			t.Errorf("%s: %v", value, err)
		}
	}
}

func TestPicturePlacementsIncludeRepeatedSources(t *testing.T) {
	blocks := []string{}
	for i := range 17 {
		blocks = append(blocks, fmt.Sprintf(`"img%d":{"sys:flavour":"affine:image","prop:sourceId":"same"}`, i))
	}
	board := func(n int) error {
		_, err := Check([]byte(`{"blocks":{` + strings.Join(blocks[:n], ",") + `}}`))
		return err
	}
	if err := board(16); err != nil {
		t.Fatal(err)
	}
	if err := board(17); !errors.Is(err, ErrPictures) {
		t.Fatalf("seventeenth placement: %v", err)
	}
}
