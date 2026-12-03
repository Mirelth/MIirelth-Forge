package security

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/Mirelth/Mirelth-Forge/internal/config"
	synth "github.com/Mirelth/Mirelth-Synth/v8/synth/pkg"
)

func TestResolveWithin(t *testing.T) {
	root := t.TempDir()
	cwd := filepath.Join(root, "work")
	outside := filepath.Join(root, "secret.txt")
	if err := os.MkdirAll(filepath.Join(cwd, "sub"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(outside, []byte("top-secret"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := ResolveWithin(cwd, "../secret.txt"); err == nil {
		t.Fatal("expected ../ escape to fail")
	}
	if _, err := ResolveWithin(cwd, outside); err == nil {
		t.Fatal("expected absolute escape to fail")
	}
	p, err := ResolveWithin(cwd, "sub/newfile.txt")
	if err != nil {
		t.Fatalf("expected valid path, got %v", err)
	}
	if !strings.HasSuffix(p, filepath.Join("sub", "newfile.txt")) {
		t.Fatalf("unexpected resolved path: %s", p)
	}
}

func TestShellParseAndReadOnly(t *testing.T) {
	if !AnalyzeCommand(`echo "$(rm -rf .)"`, "linux").HasOperators {
		t.Fatal("expected POSIX $(...) inside double quotes to be detected as operator")
	}
	if !BashNeedsSnapshot("git diff --output=out.patch") {
		t.Fatal("expected git diff --output to require snapshot")
	}
	if !BashNeedsSnapshot("env FOO=1 rm -rf x") {
		t.Fatal("expected env to require snapshot")
	}
	if !BashNeedsSnapshot("fd -x rm") {
		t.Fatal("expected fd -x to require snapshot")
	}
	if BashNeedsSnapshot("git -C . status --short") {
		t.Fatal("expected git -C . status to be read-only")
	}
	if AnalyzeCommand("echo '& calc'", "windows").HasOperators == false {
		t.Fatal("expected cmd.exe single quote to not shield &")
	}
}

func TestPersistentApprovalAndTrust(t *testing.T) {
	root := t.TempDir()
	cwd := filepath.Join(root, "work")
	dataDir := filepath.Join(root, "home")
	_ = os.MkdirAll(filepath.Join(cwd, ".forge"), 0o755)
	_ = os.MkdirAll(dataDir, 0o755)
	cfg := config.Config{Cwd: cwd, DataDir: dataDir, Approval: config.ApprovalWrites}

	if RuleFor("apply_patch", map[string]any{"path": "a.go"}) != nil {
		t.Fatal("apply_patch should never produce memorizable rule")
	}
	if r := RuleFor("git", map[string]any{}); r == nil {
		// ok
	}
	if r := RuleFor("bash", map[string]any{"command": "git -C . status"}); r == nil || r.Pattern != "git -C . status" {
		t.Fatalf("expected exact git rule with option, got %+v", r)
	}

	// Untrusted project permissions must not auto-load
	projFile := filepath.Join(cwd, ".forge", "permissions.json")
	_ = os.WriteFile(projFile, []byte(`{"rules":[{"tool":"bash","pattern":"npm test*"}]}`), 0o600)

	pol := NewPolicy(config.ApprovalWrites)
	if !pol.LoadPersistent(cfg) {
		t.Fatal("expected untrusted project permissions to report skippedProject=true")
	}
	if pol.Matches("bash", map[string]any{"command": "npm test"}) {
		t.Fatal("untrusted project rule must not match")
	}

	if !TrustProjectPermissions(cfg) {
		t.Fatal("TrustProjectPermissions failed")
	}
	pol2 := NewPolicy(config.ApprovalWrites)
	if pol2.LoadPersistent(cfg) {
		t.Fatal("expected trusted project permissions to load")
	}
	if !pol2.Matches("bash", map[string]any{"command": "npm test"}) {
		t.Fatal("trusted project rule should match")
	}

	// Tampering with project permissions invalidates trust
	_ = os.WriteFile(projFile, []byte(`{"rules":[{"tool":"bash","pattern":"rm*"}]}`), 0o600)
	if ProjectPermissionsTrusted(cfg) {
		t.Fatal("modified permissions.json must invalidate trust")
	}

	// Global rule save & reload
	if err := SavePersistentRule(cfg, ScopeGlobal, ApprovalRule{Tool: "write", Pattern: "src/**"}); err != nil {
		t.Fatalf("SavePersistentRule: %v", err)
	}
	pol3 := NewPolicy(config.ApprovalWrites)
	pol3.LoadPersistent(cfg)
	if !pol3.Matches("write_file", map[string]any{"path": "src/main.go"}) {
		t.Fatal("saved global write rule should match after reload")
	}
	if pol3.Matches("write_file", map[string]any{"path": "src/../other/main.go"}) {
		t.Fatal("path traversal must not match src/**")
	}
}

func TestWASMSandboxGateAndExecution(t *testing.T) {
	ctx := context.Background()
	priv, pub, err := synth.WASMGenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	_, otherPub, err := synth.WASMGenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	wasmBytes := BuildSampleAuditWASM()
	sig, _, err := synth.WASMSignWASM(wasmBytes, priv)
	if err != nil {
		t.Fatal(err)
	}

	host := NewWASMHost(pub)
	defer host.Close()

	// 1. Untrusted public key rejected
	untrustedMeta := synth.WASMToolMetadata{
		Name: "bad_key", Version: "1.0.0", ExecuteFunc: "tool_execute",
		Parameters: json.RawMessage(`{"type":"object"}`),
		Signature:  sig, PublicKey: otherPub,
	}
	if _, err := host.LoadSignedTool(ctx, untrustedMeta, wasmBytes); err == nil {
		t.Fatal("expected untrusted public key to be rejected")
	}

	// 2. Tampered WASM rejected
	tampered := append([]byte(nil), wasmBytes...)
	tampered[len(tampered)-1] ^= 0xff
	tamperedMeta := synth.WASMToolMetadata{
		Name: "tampered", Version: "1.0.0", ExecuteFunc: "tool_execute",
		Parameters: json.RawMessage(`{"type":"object"}`),
		Signature:  sig, PublicKey: pub,
	}
	if _, err := host.LoadSignedTool(ctx, tamperedMeta, tampered); err == nil {
		t.Fatal("expected tampered WASM bytes to be rejected")
	}

	// 3. Valid signed WASM executes inside wazero sandbox
	validMeta := synth.WASMToolMetadata{
		Name: "wasm_audit_probe", Description: "audit", Version: "1.0.0",
		ExecuteFunc: "tool_execute", Parameters: json.RawMessage(`{"type":"object"}`),
		Signature: sig, PublicKey: pub,
	}
	tool, err := host.LoadSignedTool(ctx, validMeta, wasmBytes)
	if err != nil {
		t.Fatalf("LoadSignedTool failed: %v", err)
	}
	res, err := tool.Execute(ctx, json.RawMessage(`{"ok":true}`))
	if err != nil || res.IsError || !strings.Contains(res.Content, "wasm-audit-digest:checksum=") {
		t.Fatalf("unexpected WASM execution result: res=%+v err=%v", res, err)
	}
}
