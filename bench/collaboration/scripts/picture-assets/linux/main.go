//go:build linux

// Run in a disposable Linux container with the collaboration image and the
// input files produced by draw.mjs. Do not send requests to the live service.
package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"fmt"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"time"
)

func draw(input []byte, small int) string {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "/usr/local/bin/capy-collaboration", "picture")
	cmd.Env = []string{
		"CAPY_PICTURE_FONTS=/usr/local/share/capy/fonts",
		"CAPY_PICTURE_MEMORY_LIMIT=104857600",
		fmt.Sprintf("CAPY_PICTURE_SMALL=%d", small),
	}
	cmd.Stdin = bytes.NewReader(input)
	var errbuf bytes.Buffer
	cmd.Stderr = &errbuf
	start := time.Now()
	out, err := cmd.Output()
	elapsed := time.Since(start)
	if cmd.ProcessState == nil {
		log.Fatalf("could not launch picture child: %v", err)
	}
	width, height := uint32(1568>>small), uint32(980>>small)
	status := "ok"
	if ctx.Err() != nil {
		status = "timeout"
	} else if err != nil {
		status = "exit"
		log.Printf("child: %v: %.160s", err, errbuf.String())
	} else if len(out) < 21 || out[0] != 'P' || binary.LittleEndian.Uint32(out[1:]) != width || binary.LittleEndian.Uint32(out[5:]) != height || string(out[17:21]) != "WEBP" {
		status = "invalid"
		log.Printf("unexpected reply: %.120q", out)
	}
	cpu := cmd.ProcessState.UserTime() + cmd.ProcessState.SystemTime()
	rss := cmd.ProcessState.SysUsage().(*syscall.Rusage).Maxrss
	return fmt.Sprintf("%s,%d,%.2f,%.2f,%.2f,%x", status, width, elapsed.Seconds()*1000, cpu.Seconds()*1000, float64(rss)/1024, sha256.Sum256(out))
}

func main() {
	if len(os.Args) < 2 {
		log.Fatal("pass the request files")
	}
	fmt.Println("input,round,workers,status,width,elapsed_ms,cpu_ms,rss_mib,sha256")
	for _, path := range os.Args[1:] {
		input, err := os.ReadFile(path)
		if err != nil {
			log.Fatal(err)
		}
		for round := 0; round <= 3; round++ {
			for _, small := range []int{round % 2, 1 - round%2} {
				workers := 2
				if round == 0 {
					workers = 1
				}
				results := make(chan string, workers)
				for range workers {
					go func() { results <- draw(input, small) }()
				}
				for range workers {
					fmt.Printf("%s,%d,%d,%s\n", filepath.Base(path), round, workers, <-results)
				}
			}
		}
	}
}
