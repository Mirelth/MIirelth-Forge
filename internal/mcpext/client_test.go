package mcpext

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/Mirelth/Mirelth-Forge/internal/config"
)

func TestMCPTrustResourcesPromptsAndTools(t *testing.T) {
	root := t.TempDir()
	cwd := filepath.Join(root, "work")
	dataDir := filepath.Join(root, "home")
	_ = os.MkdirAll(filepath.Join(cwd, ".forge"), 0o755)
	_ = os.MkdirAll(dataDir, 0o755)

	srvSrc := filepath.Join(root, "fake_mcp.go")
	_ = os.WriteFile(srvSrc, []byte(`package main
import (
	"bufio"
	"encoding/json"
	"fmt"
	"os"
)
func main() {
	sc := bufio.NewScanner(os.Stdin)
	for sc.Scan() {
		var req struct {
			ID     int             `+"`json:\"id\"`"+`
			Method string          `+"`json:\"method\"`"+`
			Params json.RawMessage `+"`json:\"params\"`"+`
		}
		if json.Unmarshal(sc.Bytes(), &req) != nil { continue }
		if req.ID == 0 { continue }
		var res any
		switch req.Method {
		case "initialize":
			res = map[string]any{"protocolVersion":"2024-11-05","capabilities":map[string]any{"tools":map[string]any{},"resources":map[string]any{},"prompts":map[string]any{}}}
		case "tools/list":
			res = map[string]any{"tools": []map[string]any{{"name":"echo","description":"echo text","inputSchema":map[string]any{"type":"object"}}}}
		case "tools/call":
			res = map[string]any{"content": []map[string]any{{"type":"text","text":"mcp-echo-ok"}}}
		case "resources/list":
			res = map[string]any{"resources": []map[string]any{{"uri":"repo://README","name":"readme","description":"project doc"}}}
		case "resources/read":
			res = map[string]any{"contents": []map[string]any{{"uri":"repo://README","mimeType":"text/plain","text":"hello resource"}}}
		case "prompts/list":
			res = map[string]any{"prompts": []map[string]any{{"name":"review","description":"review code"}}}
		case "prompts/get":
			res = map[string]any{"description":"review prompt","messages":[]map[string]any{{"role":"user","content":map[string]any{"type":"text","text":"please review"}}}}
		}
		b, _ := json.Marshal(map[string]any{"jsonrpc":"2.0","id":req.ID,"result":res})
		fmt.Println(string(b))
	}
}
`), 0o644)

	exe := filepath.Join(root, "fake-mcp")
	if runtime.GOOS == "windows" {
		exe += ".exe"
	}
	goBin := filepath.Join(runtime.GOROOT(), "bin", "go")
	if runtime.GOOS == "windows" {
		goBin += ".exe"
	}
	if out, err := execCommand(goBin, "build", "-o", exe, srvSrc).CombinedOutput(); err != nil {
		t.Fatalf("compile fake mcp: %v\n%s", err, string(out))
	}

	cfg := config.Config{Cwd: cwd, DataDir: dataDir}
	mcpJSON, _ := json.Marshal(mcpFile{Servers: map[string]ServerConfig{"demo": {Command: exe, Trust: "read"}}})
	_ = os.WriteFile(filepath.Join(cwd, ".forge", "mcp.json"), mcpJSON, 0o600)

	// 1. Untrusted project MCP must be skipped
	mgr1 := NewManager(context.Background(), cfg)
	if len(mgr1.Servers) != 0 || PendingProjectNotice(cfg) == "" {
		t.Fatalf("expected untrusted project MCP skipped, got servers=%d", len(mgr1.Servers))
	}
	mgr1.Close()

	// 2. Trusted project MCP exposes tools, resources, prompts
	if !TrustProject(cfg) {
		t.Fatal("TrustProject failed")
	}
	mgr2 := NewManager(context.Background(), cfg)
	defer mgr2.Close()
	if len(mgr2.Servers) != 1 {
		t.Fatalf("expected 1 connected server, got %d (%v)", len(mgr2.Servers), mgr2.Status)
	}
	entries := mgr2.SynthTools()
	byName := map[string]ToolEntry{}
	for _, e := range entries {
		byName[e.Tool.Name()] = e
	}
	for _, reqName := range []string{"mcp__demo__echo", "mcp_list_resources", "mcp_read_resource", "mcp_list_prompts", "mcp_get_prompt"} {
		if _, ok := byName[reqName]; !ok {
			t.Fatalf("missing bridged MCP tool %s", reqName)
		}
	}
	r1, err := byName["mcp__demo__echo"].Tool.Execute(context.Background(), json.RawMessage(`{"text":"hi"}`))
	if err != nil || !strings.Contains(r1.Content, "mcp-echo-ok") {
		t.Fatalf("echo failed: %+v err=%v", r1, err)
	}
	r2, err := byName["mcp_read_resource"].Tool.Execute(context.Background(), json.RawMessage(`{"server":"demo","uri":"repo://README"}`))
	if err != nil || !strings.Contains(r2.Content, "hello resource") {
		t.Fatalf("read_resource failed: %+v err=%v", r2, err)
	}
	r3, err := byName["mcp_get_prompt"].Tool.Execute(context.Background(), json.RawMessage(`{"server":"demo","name":"review"}`))
	if err != nil || !strings.Contains(r3.Content, "please review") {
		t.Fatalf("get_prompt failed: %+v err=%v", r3, err)
	}
}
