// Command loadgen is the gateway load test's generator (bench/README.md,
// gateway). `serve` stands in for Clerk and Sentry for the whole stack's life;
// `setup` signs users in once each, which provisions them as production does,
// and gives each some content; `seed-files` uploads their files, embeds and
// trash; `run` replays sessions of signed-in browsers and writes a summary;
// `pages` times every page of the heavy users' lists one request at a time.
package main

import (
	"context"
	"crypto/rsa"
	"flag"
	"fmt"
	"io"
	"log"
	"math/rand/v2"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"sync"
	"time"
)

const keyPath = "/results/clerk-key.pem"

func main() {
	if len(os.Args) < 2 {
		log.Fatal("usage: loadgen serve | setup | seed-notes | seed-classroom-images | seed-library | seed-files | seed-history | run | pages | get [flags]")
	}
	key, err := loadKey(keyPath)
	if err != nil {
		log.Fatal(err)
	}
	switch os.Args[1] {
	case "serve":
		log.Fatal(serveFakes(":9000", key))
	case "seed-classroom-images":
		seedClassroomImages(key, os.Args[2:])
	case "setup":
		setup(key, os.Args[2:])
	case "run":
		run(key, os.Args[2:])
	case "get":
		get(key, os.Args[2:])
	case "seed-notes":
		forUsers(key, "seed-notes", os.Args[2:], func(ctx context.Context, _ int, u *user) error {
			ids, err := u.workspaceIDs(ctx)
			if err != nil {
				return err
			}
			for _, ws := range ids {
				if err := u.call(ctx, http.MethodPost, "/api/workspaces/"+ws+"/materials", "/api/workspaces/{id}/materials",
					noteWithParagraphs("Long reading", 256), nil, http.StatusCreated); err != nil {
					return err
				}
			}
			return nil
		})
	case "seed-library":
		f := loadFixtures()
		forUsers(key, "seed-library", os.Args[2:], func(ctx context.Context, _ int, u *user) error {
			return u.seedFiles(ctx, f, false)
		})
	case "seed-files":
		seedFiles(key, os.Args[2:])
	case "seed-history":
		seedHistory(key, os.Args[2:])
	case "pages":
		pages(key, os.Args[2:])
	default:
		log.Fatalf("unknown command %q", os.Args[1])
	}
}

type config struct {
	target, origin string
	from, users    int
	skip           map[string]bool
}

func (c *config) flags(fs *flag.FlagSet) {
	fs.IntVar(&c.from, "from", 0, "first user index")
	fs.IntVar(&c.users, "users", 100, "users")
	c.skip = map[string]bool{}
	fs.Func("skip", `a route the tabs never send, as "GET /api/materials" (repeatable)`, func(route string) error {
		c.skip[route] = true
		return nil
	})
	c.target = os.Getenv("TARGET")
	c.origin = os.Getenv("ORIGIN")
}

func userID(i int) string { return fmt.Sprintf("user_lt%06d", i) }

// newClient talks to the gateway the way cloudflared does: requests share a
// pool of keep-alive connections, and each event stream holds one of its own.
func newClient() (api, streams *http.Client) {
	api = &http.Client{
		Timeout: 10 * time.Second,
		Transport: &http.Transport{
			MaxIdleConns: 1024, MaxIdleConnsPerHost: 1024, IdleConnTimeout: 90 * time.Second,
		},
	}
	streams = &http.Client{Transport: &http.Transport{IdleConnTimeout: 90 * time.Second}}
	return api, streams
}

func signIn(key *rsa.PrivateKey, cfg config, i int, api, streams *http.Client, rec *recorder) *user {
	token, err := sessionToken(key, userID(i), cfg.origin)
	if err != nil {
		log.Fatal(err)
	}
	return &user{id: userID(i), token: token, target: cfg.target, api: api, streams: streams, rec: rec, skip: cfg.skip, heavy: isHeavy(i),
		rng: rand.New(rand.NewPCG(uint64(i), 0x9e3779b97f4a7c15))}
}

// get prints one GET's answer as a user sees it, for checking the scenario's
// assumptions against the gateway.
func get(key *rsa.PrivateKey, args []string) {
	fs := flag.NewFlagSet("get", flag.ExitOnError)
	var cfg config
	cfg.flags(fs)
	_ = fs.Parse(args)
	token, err := sessionToken(key, userID(cfg.from), cfg.origin)
	if err != nil {
		log.Fatal(err)
	}
	req, _ := http.NewRequest(http.MethodGet, cfg.target+fs.Arg(0), nil)
	req.Header.Set("Authorization", "Bearer "+token)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		log.Fatal(err)
	}
	defer res.Body.Close()
	fmt.Println(res.Status)
	_, _ = io.Copy(os.Stdout, res.Body)
}

// forUsers runs work for each user of the range, parallel at a time, and
// writes the requests it made as /results/<name>-<from>-<users>.json.
func forUsers(key *rsa.PrivateKey, name string, args []string, work func(context.Context, int, *user) error) {
	fs := flag.NewFlagSet(name, flag.ExitOnError)
	var cfg config
	cfg.flags(fs)
	parallel := fs.Int("parallel", 32, "users at once")
	_ = fs.Parse(args)
	api, streams := newClient()
	rec := newRecorder()
	rec.measuring.Store(true)
	started := time.Now()
	queue := make(chan int)
	var wg sync.WaitGroup
	for range *parallel {
		wg.Go(func() {
			for i := range queue {
				if err := work(context.Background(), i, signIn(key, cfg, i, api, streams, rec)); err != nil {
					log.Printf("%s: %v", userID(i), err)
				}
			}
		})
	}
	for i := cfg.from; i < cfg.from+cfg.users; i++ {
		queue <- i
		if done := i - cfg.from + 1; done%500 == 0 {
			log.Printf("%s: %d users in %s", name, done, time.Since(started).Round(time.Second))
		}
	}
	close(queue)
	wg.Wait()
	s := rec.finish(cfg.users, time.Since(started))
	_ = writeSummary(fmt.Sprintf("/results/%s-%d-%d.json", name, cfg.from, cfg.users), s, os.Stdout)
}

func setup(key *rsa.PrivateKey, args []string) {
	forUsers(key, "setup", args, func(ctx context.Context, _ int, u *user) error { return u.provision(ctx) })
}

func seedFiles(key *rsa.PrivateKey, args []string) {
	f := loadFixtures()
	forUsers(key, "seed-files", args, func(ctx context.Context, i int, u *user) error {
		return u.seedFiles(ctx, f, isHeavy(i))
	})
}

// seedHistory tops up the heavy users' history (attempts, embeds, review
// sessions, trash) after a seed-files run that stopped part way.
func seedHistory(key *rsa.PrivateKey, args []string) {
	f := loadFixtures()
	forUsers(key, "seed-history", args, func(ctx context.Context, i int, u *user) error {
		if !isHeavy(i) {
			return nil
		}
		return u.seedHistory(ctx, f)
	})
}

// pages reads every list of each heavy user in the range to its end, one
// user and one request at a time, so each page's time is its cost alone.
func pages(key *rsa.PrivateKey, args []string) {
	forUsers(key, "pages", append([]string{"-parallel", "1"}, args...), func(ctx context.Context, i int, u *user) error {
		if !isHeavy(i) {
			return nil
		}
		u.tab.fetched = map[string]time.Time{}
		u.tab.pdfs = map[string][]string{}
		for _, list := range fileListPaths {
			u.scroll(ctx, list.path, list.label, 0, 0)
		}
		u.scroll(ctx, "/api/files?scope=member", "/api/files?scope=member", 0, 0)
		u.scroll(ctx, dashboardMaterials, "/api/materials?scope=member", 0, 0)
		u.scrollOffset(ctx, "/api/attempts?limit=30", "/api/attempts", 1, 0, 0)
		u.scrollOffset(ctx, "/api/review/sessions?limit=30", "/api/review/sessions", 1, 0, 0)
		spaces, err := u.workspaceIDs(ctx)
		if err != nil {
			return err
		}
		for _, ws := range spaces {
			if _, err := u.workspaceFiles(ctx, ws); err != nil {
				return err
			}
		}
		return nil
	})
}

func run(key *rsa.PrivateKey, args []string) {
	fs := flag.NewFlagSet("run", flag.ExitOnError)
	var cfg config
	cfg.flags(fs)
	// One SSH forward can saturate on thousands of active event streams.
	// Each extra port must forward to the very same disposable gateway.
	targets := []string{cfg.target}
	fs.Func("forward-port", "additional loopback HTTP forward to TARGET (repeatable, -library only)", func(value string) error {
		port, err := strconv.ParseUint(value, 10, 16)
		if err != nil || port == 0 {
			return fmt.Errorf("invalid loopback port %q", value)
		}
		targets = append(targets, fmt.Sprintf("http://127.0.0.1:%d", port))
		return nil
	})
	ramp := fs.Duration("ramp", 2*time.Minute, "time over which users start")
	duration := fs.Duration("duration", 5*time.Minute, "measured time after the ramp")
	name := fs.String("name", "", "result name (default users-N)")
	library := fs.Bool("library", false, "browse files, dashboards and study records without joining live rooms")
	idle := fs.Bool("idle", false, "tabs that open a workspace and then only hold its stream")
	_ = fs.Parse(args)
	if len(targets) > 1 && !*library {
		log.Fatal("-forward-port requires -library")
	}
	if *library && (*idle || mixedURL != "") {
		log.Fatal("-library requires an active tab without MIXED_WS")
	}
	var groups []classroom
	if path := os.Getenv("MIXED_CLASSROOMS"); path != "" {
		if *idle || *library || mixedURL == "" {
			log.Fatal("MIXED_CLASSROOMS requires mixed live sessions")
		}
		var err error
		groups, err = readClassrooms(path, cfg.from, cfg.users)
		if err != nil {
			log.Fatal(err)
		}
		log.Printf("loaded %d shared classrooms of %d", len(groups), classroomSize)
	}
	if *name == "" {
		*name = fmt.Sprintf("users-%d", cfg.users)
	}
	api, streams := newClient()
	rec := newRecorder()
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	ctx, cancel := context.WithTimeout(ctx, *ramp+*duration)
	defer cancel()
	defer stop()

	var wg sync.WaitGroup
	gap := *ramp / time.Duration(max(cfg.users, 1))
	go func() {
		select {
		case <-time.After(*ramp):
			rec.measuring.Store(true)
			log.Printf("ramp done: %d users, measuring for %s", cfg.users, *duration)
		case <-ctx.Done():
		}
	}()
	for i := cfg.from; i < cfg.from+cfg.users; i++ {
		u := signIn(key, cfg, i, api, streams, rec)
		u.target = targets[(i-cfg.from)%len(targets)]
		if groups != nil {
			u.group = &groups[(i-cfg.from)/classroomSize]
		}
		if *idle {
			wg.Go(func() { u.idle(ctx) })
		} else {
			wg.Go(func() { u.session(ctx, *library) })
		}
		select {
		case <-time.After(gap):
		case <-ctx.Done():
		}
	}
	<-ctx.Done()
	measured := *duration
	s := rec.finish(cfg.users, measured)
	wg.Wait()
	if mixedURL != "" {
		s.FailedVisits = failedVisits.Load()
		if s.FailedVisits > 0 {
			s.Pass = false
			s.FailReason = fmt.Sprintf("%d failed live visits", s.FailedVisits)
		}
	}
	if err := writeSummary(filepath.Join("/results", *name+".json"), s, os.Stdout); err != nil {
		log.Fatal(err)
	}
}
