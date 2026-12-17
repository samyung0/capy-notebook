package httpapi_test

import (
	"encoding/xml"
	"net/http"
	"slices"
	"testing"

	"github.com/samyung0/capy-notebook/server/internal/httpapi"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

func TestSitemap(t *testing.T) {
	const origin = "https://app.capynotebook.com"
	const endpoint = "/api/public/sitemap.xml"
	h, st, _, _ := openInternalHTTPWith(t, nil, func(_ *store.Store, cfg *httpapi.Config) { cfg.AppURL = origin })
	note, err := st.CreateMaterial(t.Context(), store.Material{CreatedBy: "u_owner", Kind: store.MaterialNote, Title: "Sitemap", Content: noteTestContent(t, "Study")})
	if err != nil {
		t.Fatal(err)
	}
	cleanupMaterial(t, st, note.ID)
	read := func(query string) []string {
		rec := doReq(t, h, http.MethodGet, endpoint+query, "", nil)
		var doc struct {
			URLs []string `xml:"url>loc"`
			Maps []string `xml:"sitemap>loc"`
		}
		if rec.Code != 200 || xml.Unmarshal(rec.Body.Bytes(), &doc) != nil {
			t.Fatalf("sitemap: %d %.100s", rec.Code, rec.Body.String())
		}
		return append(doc.Maps, doc.URLs...)
	}
	for _, privacy := range []store.Privacy{store.PrivacyPublic, store.PrivacyLink} {
		if _, err := st.UpdateStandaloneMaterialPrivacy(t.Context(), "u_owner", note.ID, "", privacy); err != nil {
			t.Fatal(err)
		}
		maps := read("")
		if privacy == store.PrivacyPublic && !slices.Contains(maps, origin+"/sitemap.xml?page=1") {
			t.Fatalf("index = %v", maps)
		}
		if len(maps) > 0 && slices.Contains(read("?page=1"), origin+st.MaterialSharePath(note)) != (privacy == store.PrivacyPublic) {
			t.Fatalf("wrong visibility for %s", privacy)
		}
	}
	uat, _, _, _ := openInternalHTTPWith(t, nil, func(_ *store.Store, cfg *httpapi.Config) { cfg.AppURL = "https://uat.capynotebook.com" })
	expectStatus(t, doReq(t, uat, http.MethodGet, endpoint, "", nil), 404, "UAT sitemap")
}
