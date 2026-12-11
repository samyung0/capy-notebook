package boardcatalog_test

import (
	"bytes"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"

	"github.com/samyung0/capy-notebook/server/internal/boardcatalog"
)

func TestGeneratedFilesAreCurrent(t *testing.T) {
	ts, err := boardcatalog.TypeScript()
	if err != nil {
		t.Fatal(err)
	}
	for path, want := range map[string][]byte{
		boardcatalog.TypeScriptPath: ts,
		boardcatalog.RustPath:       boardcatalog.Rust(),
	} {
		got, err := os.ReadFile(filepath.Join("..", "..", "..", filepath.FromSlash(path)))
		if err != nil {
			t.Fatalf("read %s: %v (run pnpm gen:openapi)", path, err)
		}
		if !bytes.Equal(bytes.ReplaceAll(got, []byte("\r\n"), []byte("\n")), want) {
			t.Errorf("%s is stale; run pnpm gen:openapi", path)
		}
	}
}

// Every kind names boards the catalog lists, and every parent and every prop's
// flavour is a listed block.
func TestCatalogIsConsistent(t *testing.T) {
	c := boardcatalog.Get()
	flavours := map[string]bool{}
	for _, b := range c.Blocks {
		flavours[b.Flavour] = true
	}
	boards := func(kind string, list []string) {
		if len(list) == 0 {
			t.Errorf("%s is on no board", kind)
		}
		for _, board := range list {
			if !slices.Contains(c.Boards, board) {
				t.Errorf("%s names board %q", kind, board)
			}
		}
	}
	for _, e := range c.Elements {
		boards(e.Type, e.Boards)
	}
	for _, b := range c.Blocks {
		boards(b.Flavour, b.Boards)
		for _, parent := range b.Parents {
			if !flavours[parent] {
				t.Errorf("%s sits under unlisted %s", b.Flavour, parent)
			}
		}
	}
	// A prop sits on a listed block.
	for _, p := range c.Props {
		boards(p.Flavour+"."+p.Name, p.Boards)
		if !flavours[p.Flavour] {
			t.Errorf("prop %s is on unlisted %s", p.Name, p.Flavour)
		}
	}
	// Each key is listed once and names a value (Values), or an enum, a limit or a
	// keyed list's item the catalog lists.
	keys := func(kind string, list []boardcatalog.Key) {
		seen := map[string]bool{}
		for _, k := range list {
			if seen[k.Name] {
				t.Errorf("%s lists %s twice", kind, k.Name)
			}
			seen[k.Name] = true
			if !valueFits(c, k.Value) {
				t.Errorf("%s.%s names value %q", kind, k.Name, k.Value)
			}
			if k.Required && k.Unset {
				t.Errorf("%s.%s is required yet may be unset", kind, k.Name)
			}
		}
	}
	for _, e := range c.Elements {
		keys(e.Type, e.Keys)
	}
	for _, b := range c.Blocks {
		keys(b.Flavour, b.Keys)
	}
	// A default is for a listed element's own key, never one its add takes or Yjs
	// holds.
	elementKeys := map[string]map[string]string{}
	for _, e := range c.Elements {
		elementKeys[e.Type] = map[string]string{}
		for _, k := range e.Keys {
			elementKeys[e.Type][k.Name] = k.Value
		}
	}
	for kind, fields := range c.Defaults {
		listed, ok := elementKeys[kind]
		if !ok {
			t.Errorf("defaults for unlisted element %s", kind)
		}
		for key := range fields {
			value, ok := listed[key]
			switch {
			case !ok:
				t.Errorf("default %s.%s is not one of its keys", kind, key)
			case slices.Contains([]string{"id", "type", "index", "seed", "xywh"}, key) || yjsValue(value):
				t.Errorf("default %s.%s is left out of defaults", kind, key)
			}
		}
	}
	for name, values := range c.Enums {
		for _, v := range values {
			switch v.(type) {
			case string, int:
			default:
				t.Errorf("enum %s holds %T", name, v)
			}
		}
	}
	// Each emoji is written as its code points, lowercase hex joined by "_" (the
	// names of its files under public/emoji/noto; the files are not checked).
	for _, code := range c.Emoji {
		if !emojiCode.MatchString(code) {
			t.Errorf("emoji %q is not code points", code)
		}
	}
}

var emojiCode = regexp.MustCompile(`^[0-9a-f]{4,5}(_[0-9a-f]{4,5})*$`)

// Each kind's row names its assets, its picture and its card from their lists
// (todo-canvas-picture-renderer.md §12): only a file the server resolves when
// it draws counts toward a board's pictures, and a kind the renderer refuses
// is exactly one no board the server draws (the question board) holds.
func TestRowsSayWhatTheyBringAndHowTheyDraw(t *testing.T) {
	c := boardcatalog.Get()
	row := func(kind string, boards []string, assets boardcatalog.Assets, picture, card string) {
		if !slices.Contains(boardcatalog.AssetFiles, assets.File) {
			t.Errorf("%s brings %q", kind, assets.File)
		}
		if assets.Counts != (assets.File == "picture" || assets.File == "film") {
			t.Errorf("%s: a %s counts toward the pictures: %t", kind, assets.File, assets.Counts)
		}
		if !slices.Contains(boardcatalog.Pictures, picture) {
			t.Errorf("%s's picture is %q", kind, picture)
		}
		if (picture == "refused") == slices.Contains(boards, boardcatalog.Question) {
			t.Errorf("%s's picture is %q on boards %v", kind, picture, boards)
		}
		if !slices.Contains(boardcatalog.Cards, card) {
			t.Errorf("%s's card is %q", kind, card)
		}
	}
	for _, e := range c.Elements {
		row(e.Type, e.Boards, e.Assets, e.Picture, e.Card)
	}
	for _, b := range c.Blocks {
		row(b.Flavour, b.Boards, b.Assets, b.Picture, b.Card)
	}
}

func valueFits(c boardcatalog.Catalog, value string) bool {
	parts := strings.Split(value, ":")
	limit := func(name string) bool { _, ok := c.Limits[name]; return ok }
	switch {
	case parts[0] == "enum" && len(parts) == 2:
		_, ok := c.Enums[parts[1]]
		return ok
	case parts[0] == "upTo" && len(parts) == 2:
		return limit(parts[1])
	case parts[0] == "keyed" && len(parts) == 3:
		return limit(parts[1]) && slices.Contains(boardcatalog.KeyedItems, parts[2])
	}
	return slices.Contains(boardcatalog.Values, value)
}

// yjsValue: a key's value is a Yjs type, which an add writes from its inputs.
func yjsValue(value string) bool {
	return value == "text" || strings.HasPrefix(value, "keyed:") ||
		slices.Contains([]string{"groupChildren", "mindmapChildren", "booleanMap", "surfaceElements", "children"}, value)
}
