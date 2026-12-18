package httpapi

import (
	"encoding/xml"
	"net/http"
	"strconv"
	"strings"
)

const productionApp = "https://app.capynotebook.com"
const sitemapNS = "http://www.sitemaps.org/schemas/sitemap/0.9"

type sitemapLocation struct {
	Loc string `xml:"loc"`
}

// The index and its children live at the app root so each can list both
// /w/ and /share/ URLs. Never build a canonical URL from the request Host.
func (a *api) sitemap(w http.ResponseWriter, r *http.Request) {
	if strings.TrimRight(a.cfg.AppURL, "/") != productionApp {
		http.NotFound(w, r)
		return
	}
	var doc struct {
		XMLName xml.Name
		Maps    []sitemapLocation `xml:"sitemap"`
		URLs    []sitemapLocation `xml:"url"`
	}
	doc.XMLName = xml.Name{Space: sitemapNS, Local: "urlset"}
	if r.URL.RawQuery == "" {
		count, err := a.s.SitemapPages(r.Context())
		if err != nil || count > 50000 {
			http.Error(w, "unavailable", http.StatusServiceUnavailable)
			return
		}
		if count > 0 {
			doc.XMLName.Local = "sitemapindex"
		}
		for page := 1; page <= count; page++ {
			doc.Maps = append(doc.Maps, sitemapLocation{productionApp + "/sitemap.xml?page=" + strconv.Itoa(page)})
		}
	} else {
		page, err := strconv.Atoi(r.URL.Query().Get("page"))
		if err != nil || page < 1 || page > 50000 {
			http.NotFound(w, r)
			return
		}
		paths, err := a.s.SitemapPaths(r.Context(), page)
		if err != nil {
			http.Error(w, "unavailable", http.StatusServiceUnavailable)
			return
		}
		if len(paths) == 0 {
			http.NotFound(w, r)
			return
		}
		for _, path := range paths {
			doc.URLs = append(doc.URLs, sitemapLocation{productionApp + path})
		}
	}
	w.Header().Set("Content-Type", "application/xml; charset=utf-8")
	w.Write([]byte(xml.Header))
	xml.NewEncoder(w).Encode(doc)
}
