// Package cover is the art config behind bank exam strips and the card covers
// of workspaces, item banks, quizzes and flashcard sets. The browser draws it
// (src/lib/coverArt.ts), so the pattern lists here must match the ones there.
// An image cover (Epo 2026-12-05) shows an uploaded image instead: it names
// the image's editor asset, never a URL, and reads fill ImageURL.
package cover

import (
	"crypto/sha256"
	"errors"
	"fmt"
	"regexp"
	"slices"
)

type Cover struct {
	Style   string `json:"style" enum:"symbols,doodles,shelf,paper,type,geo,hero,abstract,flat,image"`
	Color   string `json:"color" pattern:"^#[0-9a-f]{6}$" doc:"The art's colour; an image cover's shows while its image loads"`
	Kind    string `json:"kind,omitempty" enum:"math,latin,kana" doc:"The symbols, icons or paper of a symbols, doodles or paper cover"`
	Pattern string `json:"pattern,omitempty" doc:"Arches, sunburst, fan, orbit, waves, petals, steps, ribbons or tiles (lowercase) for abstract, a GeoPattern generator for geo, or a Hero Patterns name for hero"`
	Line    string `json:"line,omitempty" maxLength:"40" doc:"A paper cover's handwritten line"`
	Seed    string `json:"seed,omitempty" maxLength:"16" pattern:"^[a-z0-9]*$" doc:"Varies the generated art (Shuffle); empty uses the owner's id"`
	// Asset, X and Y are an image cover's: its image, uploaded through the
	// item's cover-uploads route, and the point of the image a card's crop
	// centres on.
	Asset string   `json:"asset,omitempty" maxLength:"64" doc:"An image cover's image: the editor asset id its cover upload answered"`
	X     *float64 `json:"x,omitempty" minimum:"0" maximum:"1" doc:"An image cover's focal point across the image, 0 the left edge and 1 the right; the card crops around it (object-position)"`
	Y     *float64 `json:"y,omitempty" minimum:"0" maximum:"1" doc:"An image cover's focal point down the image, 0 the top and 1 the bottom"`
	// ImageURL is filled on reads for whoever reads the item; never stored.
	ImageURL string `json:"imageUrl,omitempty" readOnly:"true" doc:"An image cover's image, an hour-stable link, on reads; absent once its image is gone (its uploader deleted it), when cards show the item's default look"`
}

// StyleImage is the style of a cover that shows an uploaded image.
const StyleImage = "image"

// IsImage says whether c shows an uploaded image.
func (c *Cover) IsImage() bool { return c != nil && c.Style == StyleImage }

// Stored is c as it is written: without the link a read fills.
func (c *Cover) Stored() *Cover {
	if c == nil {
		return nil
	}
	out := *c
	out.ImageURL = ""
	return &out
}

var (
	color            = regexp.MustCompile(`^#[0-9a-f]{6}$`)
	seed             = regexp.MustCompile(`^[a-z0-9]{0,16}$`)
	AbstractPatterns = []string{"arches", "sunburst", "fan", "orbit", "waves", "petals", "steps", "ribbons", "tiles"}
	GeoPatterns      = []string{"octogons", "overlappingCircles", "plusSigns", "xes", "sineWaves", "hexagons", "overlappingRings", "plaid", "triangles", "squares", "concentricCircles", "diamonds", "tessellation", "nestedSquares", "mosaicSquares", "chevrons"}
	HeroPatterns     = []string{"bankNote", "bubbles", "current", "diagonalLines", "endlessClouds", "formalInvitation", "fourPointStars", "graphPaper", "hexagons", "jigsaw", "overlappingCircles", "plus", "polkaDots", "signal", "texture", "wiggle", "xEquals", "zigZag"}
	// Palette is the covers' colour choice in the app and for defaults.
	Palette = []string{"#7866cf", "#2a78d6", "#1b9e6f", "#d0505e", "#eb6834", "#c48a00", "#5b6472"}
	// PaperPalette is a paper cover's colours: the paper itself (cream, white,
	// grey, yellow); its lines and ink are fixed.
	PaperPalette = []string{"#fbf9f3", "#ffffff", "#eceef1", "#f8efc9"}
)

// Default is an abstract pattern in a palette colour, both picked from the id so it
// is the same every time.
func Default(id string) Cover {
	sum := sha256.Sum256([]byte(id))
	return Cover{Style: "abstract", Color: Palette[int(sum[0])%len(Palette)], Pattern: AbstractPatterns[int(sum[1])%len(AbstractPatterns)]}
}

// Check accepts only the fields the cover's style draws.
func (c Cover) Check() error {
	if !color.MatchString(c.Color) {
		return errors.New("cover color must be #rrggbb in lower case")
	}
	if c.Style == "paper" && !slices.Contains(PaperPalette, c.Color) {
		return fmt.Errorf("a paper cover's color is its paper: one of %v", PaperPalette)
	}
	if !seed.MatchString(c.Seed) {
		return errors.New("cover seed must be at most 16 lower-case letters and digits")
	}
	if (c.Asset != "") != (c.Style == StyleImage) || (c.X != nil) != (c.Style == StyleImage) || (c.Y != nil) != (c.Style == StyleImage) {
		return errors.New("an image cover takes asset, x and y, and only an image cover does")
	}
	if c.Style == StyleImage {
		if *c.X < 0 || *c.X > 1 || *c.Y < 0 || *c.Y > 1 {
			return errors.New("an image cover's focal point is within 0 and 1")
		}
		if c.Seed != "" {
			return errors.New("an image cover takes no seed")
		}
	}
	kinded := c.Style == "symbols" || c.Style == "doodles" || c.Style == "paper"
	if kinded != slices.Contains([]string{"math", "latin", "kana"}, c.Kind) {
		return fmt.Errorf("a %s cover takes kind only for symbols, doodles and paper", c.Style)
	}
	switch c.Style {
	case "abstract":
		if !slices.Contains(AbstractPatterns, c.Pattern) {
			return fmt.Errorf("unknown abstract pattern %q", c.Pattern)
		}
	case "geo":
		if !slices.Contains(GeoPatterns, c.Pattern) {
			return fmt.Errorf("unknown geo pattern %q", c.Pattern)
		}
	case "hero":
		if !slices.Contains(HeroPatterns, c.Pattern) {
			return fmt.Errorf("unknown hero pattern %q", c.Pattern)
		}
	case "symbols", "doodles", "paper", "shelf", "type", "flat", StyleImage:
		if c.Pattern != "" {
			return errors.New("only abstract, geo and hero covers take a pattern")
		}
	default:
		return fmt.Errorf("unknown cover style %q", c.Style)
	}
	if c.Line != "" && (c.Style != "paper" || len([]rune(c.Line)) > 40) {
		return errors.New("only a paper cover takes a line, of at most 40 characters")
	}
	return nil
}
