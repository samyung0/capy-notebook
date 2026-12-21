package main

import (
	"bytes"
	"context"
	"crypto/rsa"
	"encoding/json"
	"flag"
	"fmt"
	"log"
	"net/http"
	"os"
	"time"
)

// Run once before measurement using a separate companion process.
func seedClassroomImages(key *rsa.PrivateKey, args []string) {
	fs := flag.NewFlagSet("seed-classroom-images", flag.ExitOnError)
	var cfg config
	cfg.flags(fs)
	_ = fs.Parse(args)
	groups, err := readClassrooms(os.Getenv("MIXED_CLASSROOMS"), cfg.from, cfg.users)
	if err != nil {
		log.Fatal(err)
	}
	if mixedURL == "" {
		log.Fatal("requires MIXED_WS")
	}
	f := loadFixtures()
	api, streams := newClient()
	rec := newRecorder()
	ctx := context.Background()
	peer := &http.Client{Timeout: 25 * time.Second}
	for _, g := range groups {
		u := signIn(key, cfg, g.First, api, streams, rec)
		images := make([]string, 8)
		for i := range images {
			var asset struct{ AssetID string }
			meta := map[string]any{"name": "classroom.png", "contentType": "image/png", "sizeBytes": len(f.png), "purpose": "image"}
			err := u.upload(ctx, "/api/materials/"+g.Canvas+"/editor-assets/uploads", "/api/materials/{id}/editor-assets/uploads", meta, f.png, &asset)
			if err != nil || asset.AssetID == "" {
				log.Fatalf("canvas %s upload failed: %v", g.Canvas, err)
			}
			images[i] = asset.AssetID
		}
		token := u.ticket(ctx, g.Canvas, true)
		if token == "" {
			log.Fatal("no write ticket")
		}
		raw, _ := json.Marshal(map[string]any{"url": mixedURL, "token": token, "document": g.Canvas, "kind": "canvas", "durationMs": 50, "write": true, "images": images, "imageBytes": len(f.png)})
		res, err := peer.Post("http://127.0.0.1:9191/visit", "application/json", bytes.NewReader(raw))
		if err != nil {
			log.Fatal(err)
		}
		var out struct {
			OK     bool
			Acked  int
			Reason string
		}
		err = json.NewDecoder(res.Body).Decode(&out)
		res.Body.Close()
		if err != nil || !out.OK || out.Acked != 1 {
			log.Fatalf("canvas %s failed: %v %s", g.Canvas, err, out.Reason)
		}
		fmt.Println(g.Canvas, len(images))
	}
}
