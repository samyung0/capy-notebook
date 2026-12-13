package cover

import "testing"

func TestCoverCheck(t *testing.T) {
	for _, c := range []Cover{
		{Style: "symbols", Color: "#7866cf", Kind: "math"},
		{Style: "paper", Color: "#fbf9f3", Kind: "kana", Line: "わたしは がくせいです。"},
		{Style: "abstract", Color: "#1b9e6f", Pattern: "arches"},
		{Style: "abstract", Color: "#7866cf", Pattern: "sunburst", Seed: "j92a"},
		{Style: "abstract", Color: "#2a78d6", Pattern: "fan"},
		{Style: "geo", Color: "#1b9e6f", Pattern: "hexagons"},
		{Style: "shelf", Color: "#d0505e", Seed: "k3x9"},
		{Style: "image", Color: "#5b6472", Asset: "asset_0a1b2c3d4e", X: ptr(0.5), Y: ptr(0)},
		Default("hkdse"),
	} {
		if err := c.Check(); err != nil {
			t.Fatalf("%+v: %v", c, err)
		}
	}
	for _, c := range []Cover{
		{Style: "symbols", Color: "#7866CF", Kind: "math"},
		{Style: "symbols", Color: "#7866cf"},
		{Style: "type", Color: "#7866cf", Kind: "math"},
		{Style: "abstract", Color: "#7866cf", Pattern: "hexagons"},
		{Style: "hero", Color: "#7866cf", Pattern: "topography"},
		{Style: "symbols", Color: "#7866cf", Kind: "math", Line: "x"},
		{Style: "photo", Color: "#7866cf"},
		{Style: "paper", Color: "#2a78d6", Kind: "latin"},
		{Style: "type", Color: "#7866cf", Seed: "Not-Lower"},
		{Style: "image", Color: "#5b6472", Asset: "asset_0a1b2c3d4e", X: ptr(0.5)},
		{Style: "image", Color: "#5b6472", Asset: "asset_0a1b2c3d4e", X: ptr(1.2), Y: ptr(0.5)},
		{Style: "geo", Color: "#1b9e6f", Pattern: "hexagons", Asset: "asset_0a1b2c3d4e"},
	} {
		if c.Check() == nil {
			t.Fatalf("accepted %+v", c)
		}
	}
}

func ptr(v float64) *float64 { return &v }
