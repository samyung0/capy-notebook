// Package boardjson checks a canvas board as Postgres keeps it (Epo
// 2026-12-12, todo-canvas-picture-renderer.md §13): board JSON, the board's
// Yjs `blocks` root written out (collab's board_agent/board_json.rs and the
// browser's src/features/blocksuite/boardJson.ts convert it). Go checks only
// its outline, picture count, size, depth and text; what a board holds is checked by the
// browser that opens it and by collab, as before.
package boardjson

import (
	"bytes"
	"compress/gzip"
	"encoding/json"
	"errors"
	"strconv"
	"unicode/utf16"
	"unicode/utf8"

	"github.com/samyung0/capy-notebook/server/internal/boardcatalog"
	"github.com/samyung0/capy-notebook/server/internal/fieldlimits"
)

// Placements count independently of source ids, including pictures in notes.
var counted = func() map[string]bool {
	kinds := map[string]bool{}
	for _, block := range boardcatalog.Get().Blocks {
		if block.Assets.Counts {
			kinds[block.Flavour] = true
		}
	}
	return kinds
}()

var (
	// ErrPictures counts placements, even when several blocks use one file.
	ErrPictures = errors.New("too many pictures on a drawing")
	// ErrTooBig is a board past fieldlimits.DrawingBoardBytes as compact JSON.
	ErrTooBig = errors.New("board too big")
	// ErrNotBoard is JSON that is not a board's outline, nests past
	// fieldlimits.DrawingBoardDepth, or holds text Postgres cannot keep:
	// invalid UTF-8, a NUL or a lone surrogate.
	ErrNotBoard = errors.New("not a board")
)

// Board is a checked board.
type Board struct {
	// JSON is the board as compact JSON, what is stored and counted against
	// the cap.
	JSON json.RawMessage
	// Bytes is its gzipped size, what its payer is charged (Epo 2026-11-06:
	// every stored byte of a drawing cut as far as it goes; Postgres
	// compresses the stored JSON itself).
	Bytes int64
}

// Check checks a board sent as JSON: `{"blocks": {<id>: {…}}}`, at most
// fieldlimits.DrawingBoardBytes compact (Epo 2026-12-12: 525 KiB),
// fieldlimits.DrawingBoardDepth deep, and its text valid UTF-8 with no NUL
// and no lone surrogate, which Postgres refuses.
func Check(raw []byte) (Board, error) {
	var compact bytes.Buffer
	if err := json.Compact(&compact, raw); err != nil {
		return Board{}, ErrNotBoard
	}
	if compact.Len() > fieldlimits.DrawingBoardBytes {
		return Board{}, ErrTooBig
	}
	if !utf8.Valid(compact.Bytes()) {
		return Board{}, ErrNotBoard
	}
	if deepest, kept := scan(compact.Bytes()); deepest > fieldlimits.DrawingBoardDepth || !kept {
		return Board{}, ErrNotBoard
	}
	var outline struct {
		Blocks map[string]map[string]json.RawMessage `json:"blocks"`
	}
	decoder := json.NewDecoder(bytes.NewReader(compact.Bytes()))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&outline); err != nil || outline.Blocks == nil {
		return Board{}, ErrNotBoard
	}
	pictures := 0
	for _, block := range outline.Blocks {
		if block == nil {
			return Board{}, ErrNotBoard
		}
		var kind string
		if raw := block["sys:flavour"]; raw != nil && json.Unmarshal(raw, &kind) == nil && counted[kind] {
			pictures++
			if pictures > fieldlimits.BoardPictures {
				return Board{}, ErrPictures
			}
		}
	}
	size, err := Gzipped(compact.Bytes())
	if err != nil {
		return Board{}, err
	}
	return Board{JSON: compact.Bytes(), Bytes: size}, nil
}

// Gzipped is the size of data gzipped at the best compression.
func Gzipped(data []byte) (int64, error) {
	var out bytes.Buffer
	w, err := gzip.NewWriterLevel(&out, gzip.BestCompression)
	if err != nil {
		return 0, err
	}
	if _, err := w.Write(data); err != nil {
		return 0, err
	}
	if err := w.Close(); err != nil {
		return 0, err
	}
	return int64(out.Len()), nil
}

// scan reads valid compact JSON for the deepest level of its objects and
// lists, and whether Postgres keeps every escape in its strings: no NUL
// (`\u0000`), and a surrogate only as a high one followed by a low one.
func scan(data []byte) (deepest int, kept bool) {
	depth, inString := 0, false
	for i := 0; i < len(data); i++ {
		c := data[i]
		switch {
		case inString && c == '\\' && data[i+1] == 'u':
			r := escaped(data[i:])
			i += 5
			switch {
			case r == 0 || r >= 0xdc00 && r <= 0xdfff:
				return deepest, false
			case utf16.IsSurrogate(r):
				if low := escaped(data[i+1:]); low < 0xdc00 || low > 0xdfff {
					return deepest, false
				}
				i += 6
			}
		case inString && c == '\\':
			i++
		case c == '"':
			inString = !inString
		case inString:
		case c == '{' || c == '[':
			depth++
			deepest = max(deepest, depth)
		case c == '}' || c == ']':
			depth--
		}
	}
	return deepest, true
}

// escaped is the code unit of the `\uXXXX` escape data starts with, or -1.
func escaped(data []byte) rune {
	if len(data) < 6 || data[0] != '\\' || data[1] != 'u' {
		return -1
	}
	unit, err := strconv.ParseUint(string(data[2:6]), 16, 16)
	if err != nil {
		return -1
	}
	return rune(unit)
}
