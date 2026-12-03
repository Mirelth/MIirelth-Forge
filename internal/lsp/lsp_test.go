package lsp

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestSpecForAndWarmLSPPool(t *testing.T) {
	defer DisposeAll()

	if spec, ok := SpecFor("main.go"); !ok || spec.Command != "gopls" {
		t.Fatalf("expected gopls for .go, got %+v ok=%v", spec, ok)
	}
	if spec, ok := SpecFor("lib.rs"); !ok || spec.Command != "rust-analyzer" {
		t.Fatalf("expected rust-analyzer for .rs, got %+v ok=%v", spec, ok)
	}
	if spec, ok := SpecFor("app.ts"); !ok || spec.Command != "typescript-language-server" {
		t.Fatalf("expected tsserver for .ts, got %+v ok=%v", spec, ok)
	}
	if spec, ok := SpecFor("script.py"); !ok || spec.Command != "pyright-langserver" {
		t.Fatalf("expected pyright for .py, got %+v ok=%v", spec, ok)
	}

	root := t.TempDir()
	cwd := filepath.Join(root, "work")
	binDir := filepath.Join(root, "path-bin")
	_ = os.MkdirAll(cwd, 0o755)
	_ = os.MkdirAll(binDir, 0o755)

	// Ensure cwd itself is skipped even if in PATH
	targetGo := filepath.Join(cwd, "main.go")
	_ = os.WriteFile(targetGo, []byte("package main\nfunc main() {}\n"), 0o644)
	if runtime.GOOS == "windows" {
		_ = os.WriteFile(filepath.Join(cwd, "gopls.cmd"), []byte("@echo off\r\necho pwned\r\n"), 0o644)
	} else {
		_ = os.WriteFile(filepath.Join(cwd, "gopls"), []byte("#!/bin/sh\necho pwned\n"), 0o755)
	}
	t.Setenv("PATH", cwd)
	if got := ResolveOnPath("gopls", cwd); got != "" {
		t.Fatalf("cwd binary must be skipped, got %s", got)
	}

	// Build a real self-contained fake gopls binary in binDir to test didOpen -> didChange reuse
	fakeSrc := filepath.Join(root, "fake_lsp.go")
	logFile := filepath.Join(root, "events.log")
	_ = os.WriteFile(fakeSrc, []byte(`package main
import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"strconv"
	"strings"
)
func send(v any) {
	b, _ := json.Marshal(v)
	fmt.Printf("Content-Length: %d\r\n\r\n%s", len(b), string(b))
}
func main() {
	logPath := os.Getenv("FORGE_LSP_LOG")
	_ = os.WriteFile(logPath, append(readOrEmpty(logPath), []byte("spawn\n")...), 0644)
	br := bufio.NewReader(os.Stdin)
	for {
		n := -1
		for {
			l, err := br.ReadString('\n')
			if err != nil { return }
			t := strings.TrimRight(l, "\r\n")
			if t == "" { break }
			if strings.HasPrefix(strings.ToLower(t), "content-length:") {
				n, _ = strconv.Atoi(strings.TrimSpace(t[15:]))
			}
		}
		if n <= 0 { continue }
		body := make([]byte, n)
		if _, err := io.ReadFull(br, body); err != nil { return }
		var m struct {
			ID     *int `+"`json:\"id\"`"+`
			Method string `+"`json:\"method\"`"+`
			Params struct {
				TextDocument struct { URI string `+"`json:\"uri\"`"+` } `+"`json:\"textDocument\"`"+`
			} `+"`json:\"params\"`"+`
		}
		_ = json.Unmarshal(body, &m)
		switch m.Method {
		case "initialize":
			send(map[string]any{"jsonrpc":"2.0","id":*m.ID,"result":map[string]any{"capabilities":map[string]any{"textDocumentSync":1}}})
		case "textDocument/didOpen":
			_ = os.WriteFile(logPath, append(readOrEmpty(logPath), []byte("didOpen\n")...), 0644)
			send(map[string]any{"jsonrpc":"2.0","method":"textDocument/publishDiagnostics","params":map[string]any{
				"uri": m.Params.TextDocument.URI,
				"diagnostics": []map[string]any{{"range":map[string]any{"start":map[string]any{"line":0,"character":0}},"severity":1,"message":"v1-err","source":"fake"}},
			}})
		case "textDocument/didChange":
			_ = os.WriteFile(logPath, append(readOrEmpty(logPath), []byte("didChange\n")...), 0644)
			send(map[string]any{"jsonrpc":"2.0","method":"textDocument/publishDiagnostics","params":map[string]any{
				"uri": m.Params.TextDocument.URI,
				"diagnostics": []map[string]any{{"range":map[string]any{"start":map[string]any{"line":1,"character":2}},"severity":2,"message":"v2-warn","source":"fake"}},
			}})
		case "shutdown":
			send(map[string]any{"jsonrpc":"2.0","id":*m.ID,"result":nil})
		case "exit":
			return
		default:
			if m.ID != nil { send(map[string]any{"jsonrpc":"2.0","id":*m.ID,"result":nil}) }
		}
	}
}
func readOrEmpty(p string) []byte { b, _ := os.ReadFile(p); return b }
`), 0o644)

	exeName := "gopls"
	if runtime.GOOS == "windows" {
		exeName = "gopls.exe"
	}
	fakeBin := filepath.Join(binDir, exeName)
	// Build helper via `go build`
	goExe := ResolveOnPath("go", cwd)
	if goExe == "" {
		goExe = "go"
	}
	_ = goExe
	// Actually in `go test` PATH has `go`! Capture it before overwriting PATH.
	t.Setenv("FORGE_LSP_LOG", logFile)
	origPath := os.Getenv("PATH")
	// Compile fake lsp while original PATH is active? Wait: we already set PATH=cwd above!
	// Look up go in origPath? Wait: t.Setenv already ran above, so let's restore in test or use runtime.GOROOT()/bin/go.
	goBinary := filepath.Join(runtime.GOROOT(), "bin", "go")
	if runtime.GOOS == "windows" {
		goBinary += ".exe"
	}
	_ = origPath
	if out, err := execBuild(goBinary, fakeSrc, fakeBin); err != nil {
		t.Fatalf("compile fake lsp failed: %v\n%s", err, out)
	}

	t.Setenv("PATH", binDir)
	res1, err := Diagnose(context.Background(), cwd, "main.go")
	if err != nil || !strings.Contains(res1, "v1-err") {
		t.Fatalf("first Diagnose failed: err=%v res=%s", err, res1)
	}
	_ = os.WriteFile(targetGo, []byte("package main\nfunc main() { _ = 1 }\n"), 0o644)
	res2, err := Diagnose(context.Background(), cwd, "main.go")
	if err != nil || !strings.Contains(res2, "v2-warn") {
		t.Fatalf("second Diagnose failed: err=%v res=%s", err, res2)
	}
	eventsRaw, _ := os.ReadFile(logFile)
	events := strings.TrimSpace(strings.ReplaceAll(string(eventsRaw), "\r\n", "\n"))
	if events != "spawn\ndidOpen\ndidChange" {
		t.Fatalf("expected warm LSP reuse [spawn, didOpen, didChange], got:\n%s", events)
	}
}

func execBuild(goBin, src, out string) (string, error) {
	// Use os/exec directly
	c := execCommand(goBin, "build", "-o", out, src)
	b, err := c.CombinedOutput()
	return fmt.Sprintf("%s", string(b)), err
}
