package tools

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/Mirelth/Mirelth-Forge/internal/config"
	"github.com/Mirelth/Mirelth-Forge/internal/security"
	"github.com/Mirelth/Mirelth-Forge/internal/snapshot"
	synth "github.com/Mirelth/Mirelth-Synth/v8/synth/pkg"
)

func newTestExecutor(t *testing.T, mode config.Mode, yes bool, confirm ConfirmFunc, subRunner func(context.Context, []string) ([]string, error)) (*synth.ToolExecutor, *Guard, string, string) {
	t.Helper()
	root := t.TempDir()
	cwd := filepath.Join(root, "work")
	home := filepath.Join(root, "home")
	if err := os.MkdirAll(cwd, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(home, 0o755); err != nil {
		t.Fatal(err)
	}
	cfg := config.Load(config.Overrides{
		Provider: "demo",
		Cwd:      cwd,
		DataDir:  home,
		Mode:     mode,
		Yes:      yes,
	})
	pol := security.NewPolicy(cfg.Approval)
	snaps := snapshot.NewStore(cwd, home, "test-sess")
	guard := &Guard{
		Cfg:            &cfg,
		Policy:         pol,
		Snapshots:      snaps,
		Locks:          synth.NewFileLockManager(),
		Confirm:        confirm,
		SubagentRunner: subRunner,
	}
	reg, err := RegisterAll(&cfg, guard, nil, nil)
	if err != nil {
		t.Fatalf("RegisterAll: %v", err)
	}
	return synth.NewToolExecutor(reg), guard, cwd, home
}

func mustExec(t *testing.T, exec *synth.ToolExecutor, name string, args map[string]any) *synth.ToolResult {
	t.Helper()
	raw, err := json.Marshal(args)
	if err != nil {
		t.Fatal(err)
	}
	res, err := exec.Execute(context.Background(), &synth.ToolFunctionCall{
		ID:   "call-" + name,
		Name: name,
		Args: string(raw),
	})
	if err != nil {
		t.Fatalf("Execute(%s) returned error: %v", name, err)
	}
	return res
}

func TestReadWriteAndListDir(t *testing.T) {
	exec, _, cwd, _ := newTestExecutor(t, config.ModeBuild, true, nil, nil)

	// write_file creates parent directories
	wres := mustExec(t, exec, "write_file", map[string]any{
		"path":    "sub/hello.txt",
		"content": "line1\nline2\nline3\nline4",
	})
	if wres.IsError || !strings.Contains(wres.Content, "已创建") {
		t.Fatalf("write_file failed: %+v", wres)
	}

	// overwrite reports 已覆盖
	wres2 := mustExec(t, exec, "write_file", map[string]any{
		"path":    "sub/hello.txt",
		"content": "line1\nline2\nline3\nline4",
	})
	if wres2.IsError || !strings.Contains(wres2.Content, "已覆盖") {
		t.Fatalf("write_file overwrite failed: %+v", wres2)
	}

	// read_file with offset/limit
	rres := mustExec(t, exec, "read_file", map[string]any{
		"path":   "sub/hello.txt",
		"offset": 2,
		"limit":  2,
	})
	if rres.IsError || !strings.Contains(rres.Content, "2 | line2") || !strings.Contains(rres.Content, "offset=4") {
		t.Fatalf("read_file slice unexpected: %+v", rres)
	}

	// binary file rejected
	_ = os.WriteFile(filepath.Join(cwd, "bin.dat"), []byte{0, 1, 2, 3, 0, 4}, 0o644)
	bres := mustExec(t, exec, "read_file", map[string]any{"path": "bin.dat"})
	if !bres.IsError || !strings.Contains(bres.Content, "二进制") {
		t.Fatalf("expected binary rejection, got %+v", bres)
	}

	// path traversal rejected
	tres := mustExec(t, exec, "read_file", map[string]any{"path": "../escape.txt"})
	if !tres.IsError {
		t.Fatalf("expected path escape error, got %+v", tres)
	}

	// list_dir lists directories before files
	lres := mustExec(t, exec, "list_dir", map[string]any{})
	if lres.IsError {
		t.Fatalf("list_dir failed: %+v", lres)
	}
	subIdx := strings.Index(lres.Content, "sub/")
	binIdx := strings.Index(lres.Content, "bin.dat")
	if subIdx < 0 || binIdx < 0 || subIdx > binIdx {
		t.Fatalf("expected directory before file in list_dir: %s", lres.Content)
	}
}

func TestEditFileExactCRLFAndFuzzy(t *testing.T) {
	exec, _, cwd, _ := newTestExecutor(t, config.ModeBuild, true, nil, nil)

	// 1. Exact single & multi-match guard
	p := filepath.Join(cwd, "a.go")
	_ = os.WriteFile(p, []byte("foo\nbar\nfoo\n"), 0o644)
	ambig := mustExec(t, exec, "edit_file", map[string]any{"path": "a.go", "old_str": "foo", "new_str": "baz"})
	if !ambig.IsError || !strings.Contains(ambig.Content, "replace_all=true") {
		t.Fatalf("expected ambiguity error, got %+v", ambig)
	}
	all := mustExec(t, exec, "edit_file", map[string]any{"path": "a.go", "old_str": "foo", "new_str": "baz", "replace_all": true})
	if all.IsError {
		t.Fatalf("replace_all failed: %+v", all)
	}
	got, _ := os.ReadFile(p)
	if string(got) != "baz\nbar\nbaz\n" {
		t.Fatalf("unexpected replace_all output: %q", string(got))
	}

	// 2. Pure CRLF file preserves CRLF when old_str uses LF
	pcrlf := filepath.Join(cwd, "win.txt")
	_ = os.WriteFile(pcrlf, []byte("alpha\r\nbeta\r\ngamma\r\n"), 0o644)
	cres := mustExec(t, exec, "edit_file", map[string]any{
		"path":    "win.txt",
		"old_str": "alpha\nbeta",
		"new_str": "ALPHA\nBETA",
	})
	if cres.IsError || !strings.Contains(cres.Content, "保留 CRLF") {
		t.Fatalf("expected CRLF-preserving edit, got %+v", cres)
	}
	gotCRLF, _ := os.ReadFile(pcrlf)
	if string(gotCRLF) != "ALPHA\r\nBETA\r\ngamma\r\n" {
		t.Fatalf("CRLF not preserved: %q", string(gotCRLF))
	}

	// 3. Fuzzy indentation match + fuzzy ambiguity rejection
	pfuzzy := filepath.Join(cwd, "ind.go")
	_ = os.WriteFile(pfuzzy, []byte("func a() {\n\t\treturn 1\n}\n"), 0o644)
	fres := mustExec(t, exec, "edit_file", map[string]any{
		"path":    "ind.go",
		"old_str": "return   1",
		"new_str": "\treturn 2",
	})
	if fres.IsError || !strings.Contains(fres.Content, "模糊匹配") {
		t.Fatalf("expected fuzzy match, got %+v", fres)
	}
	_ = os.WriteFile(pfuzzy, []byte("  x  =  1\n    x   =   1\n"), 0o644)
	famb := mustExec(t, exec, "edit_file", map[string]any{
		"path":    "ind.go",
		"old_str": "x = 1",
		"new_str": "x = 2",
	})
	if !famb.IsError || !strings.Contains(famb.Content, "模糊匹配") {
		t.Fatalf("expected fuzzy ambiguity error, got %+v", famb)
	}
}

func TestApplyPatchMultiFileAndAtomicity(t *testing.T) {
	exec, _, cwd, _ := newTestExecutor(t, config.ModeBuild, true, nil, nil)
	_ = os.WriteFile(filepath.Join(cwd, "keep.txt"), []byte("one\ntwo\nthree\n"), 0o644)
	_ = os.WriteFile(filepath.Join(cwd, "drop.txt"), []byte("bye\n"), 0o644)

	// 1. Failing second hunk aborts entire patch with zero changes
	badPatch := strings.Join([]string{
		"*** Begin Patch",
		"*** Update File: keep.txt",
		"@@ -1,3 +1,3 @@",
		" one",
		"-two",
		"+TWO",
		" three",
		"*** Update File: keep.txt",
		"@@ -1,2 +1,2 @@",
		"-does_not_exist",
		"+nope",
		"*** End Patch",
	}, "\n")
	bres := mustExec(t, exec, "apply_patch", map[string]any{"patch": badPatch})
	if !bres.IsError {
		t.Fatalf("expected apply_patch failure, got %+v", bres)
	}
	rawKeep, _ := os.ReadFile(filepath.Join(cwd, "keep.txt"))
	if string(rawKeep) != "one\ntwo\nthree\n" {
		t.Fatalf("keep.txt should remain unchanged after failed patch, got %q", string(rawKeep))
	}

	// 2. Valid multi-op patch: update + add + delete
	goodPatch := strings.Join([]string{
		"*** Begin Patch",
		"*** Update File: keep.txt",
		"@@ -1,3 +1,3 @@",
		" one",
		"-two",
		"+TWO",
		" three",
		"*** Add File: added/new.txt",
		"+hello",
		"+world",
		"*** Delete File: drop.txt",
		"*** End Patch",
	}, "\n")
	gres := mustExec(t, exec, "apply_patch", map[string]any{"patch": goodPatch})
	if gres.IsError {
		t.Fatalf("apply_patch failed: %+v", gres)
	}
	rawKeep, _ = os.ReadFile(filepath.Join(cwd, "keep.txt"))
	if string(rawKeep) != "one\nTWO\nthree\n" {
		t.Fatalf("unexpected updated keep.txt: %q", string(rawKeep))
	}
	rawNew, err := os.ReadFile(filepath.Join(cwd, "added/new.txt"))
	if err != nil || string(rawNew) != "hello\nworld" {
		t.Fatalf("unexpected added/new.txt: %q err=%v", string(rawNew), err)
	}
	if _, err := os.Stat(filepath.Join(cwd, "drop.txt")); !os.IsNotExist(err) {
		t.Fatalf("expected drop.txt to be deleted")
	}
}

func TestGlobGrepAndRepoMap(t *testing.T) {
	exec, _, cwd, _ := newTestExecutor(t, config.ModeBuild, true, nil, nil)
	_ = os.MkdirAll(filepath.Join(cwd, "pkg"), 0o755)
	_ = os.MkdirAll(filepath.Join(cwd, "node_modules/x"), 0o755)
	longChinese := "const msg = \"" + strings.Repeat("你好世界", 120) + "\""
	_ = os.WriteFile(filepath.Join(cwd, "pkg/sample.go"), []byte("package pkg\nfunc HelloWorld() {}\n"+longChinese+"\n"), 0o644)
	_ = os.WriteFile(filepath.Join(cwd, "node_modules/x/skip.go"), []byte("func Ignored() {}\n"), 0o644)

	// glob skips node_modules
	gl := mustExec(t, exec, "glob", map[string]any{"pattern": "**/*.go"})
	if gl.IsError || !strings.Contains(gl.Content, "pkg/sample.go") || strings.Contains(gl.Content, "node_modules") {
		t.Fatalf("unexpected glob result: %+v", gl)
	}

	// grep with long Chinese line produces valid UTF-8 truncation
	gr := mustExec(t, exec, "grep", map[string]any{"pattern": "你好世界", "glob": "*.go"})
	if gr.IsError || !strings.Contains(gr.Content, "pkg/sample.go:3:") {
		t.Fatalf("unexpected grep result: %+v", gr)
	}
	if !utf8.ValidString(gr.Content) {
		t.Fatalf("grep truncated Chinese line into invalid UTF-8: %q", gr.Content)
	}

	// repo_map extracts symbols
	rm := mustExec(t, exec, "repo_map", map[string]any{})
	if rm.IsError || !strings.Contains(rm.Content, "HelloWorld") {
		t.Fatalf("unexpected repo_map result: %+v", rm)
	}
}

func TestBashExecutionTimeoutAndUTF8Truncation(t *testing.T) {
	exec, _, _, _ := newTestExecutor(t, config.ModeBuild, true, nil, nil)

	// Normal command
	okRes := mustExec(t, exec, "bash", map[string]any{"command": "echo forge-ok"})
	if okRes.IsError || !strings.Contains(okRes.Content, "forge-ok") {
		t.Fatalf("bash echo failed: %+v", okRes)
	}

	// Non-zero exit returns IsError
	failCmd := "exit 7"
	if runtime.GOOS == "windows" {
		failCmd = "exit /b 7"
	}
	errRes := mustExec(t, exec, "bash", map[string]any{"command": failCmd})
	if !errRes.IsError || !strings.Contains(errRes.Content, "[exit 7]") {
		t.Fatalf("expected exit 7 error, got %+v", errRes)
	}

	// Timeout kills process tree promptly
	sleepCmd := "sleep 10"
	if runtime.GOOS == "windows" {
		sleepCmd = "ping -n 10 127.0.0.1 >nul"
	}
	toRes := mustExec(t, exec, "bash", map[string]any{"command": sleepCmd, "timeout": 1})
	if !toRes.IsError || !strings.Contains(toRes.Content, "超时") {
		t.Fatalf("expected timeout error, got %+v", toRes)
	}
}

func TestGuardApprovalChoicesAndSpawnAgentTool(t *testing.T) {
	var seenPrompts []ApprovalPrompt
	choice := ChoiceNo
	var gotSubTasks []string
	subErr := error(nil)

	exec, guard, _, _ := newTestExecutor(t, config.ModeBuild, false,
		func(req ApprovalPrompt) ApprovalChoice {
			seenPrompts = append(seenPrompts, req)
			return choice
		},
		func(_ context.Context, prompts []string) ([]string, error) {
			gotSubTasks = append([]string(nil), prompts...)
			if subErr != nil {
				return nil, subErr
			}
			out := make([]string, len(prompts))
			for i, p := range prompts {
				out[i] = "done:" + p
			}
			return out, nil
		},
	)

	// 1. Denied write_file does not execute
	resNo := mustExec(t, exec, "write_file", map[string]any{"path": "sub/a.txt", "content": "hi"})
	if !resNo.IsError || !strings.Contains(resNo.Content, "拒绝") || len(seenPrompts) != 1 {
		t.Fatalf("expected rejection prompt, got res=%+v prompts=%d", resNo, len(seenPrompts))
	}

	// 2. ChoiceAlways remembers directory rule so second write in same dir skips prompt
	choice = ChoiceAlways
	resYes := mustExec(t, exec, "write_file", map[string]any{"path": "sub/a.txt", "content": "hi"})
	if resYes.IsError || len(seenPrompts) != 2 {
		t.Fatalf("expected ChoiceAlways success, got res=%+v prompts=%d", resYes, len(seenPrompts))
	}
	resSkip := mustExec(t, exec, "write_file", map[string]any{"path": "sub/b.txt", "content": "hi2"})
	if resSkip.IsError || len(seenPrompts) != 2 {
		t.Fatalf("expected remembered rule to skip prompt, got res=%+v prompts=%d", resSkip, len(seenPrompts))
	}
	if len(guard.Policy.List()) == 0 {
		t.Fatalf("expected remembered policy rule")
	}

	// 3. spawn_agent works in Plan mode and caps to 6 tasks
	guard.Cfg.Mode = config.ModePlan
	sres := mustExec(t, exec, "spawn_agent", map[string]any{
		"tasks": []string{"t1", "t2", "t3", "t4", "t5", "t6", "t7"},
	})
	if sres.IsError || len(gotSubTasks) != 6 || !strings.Contains(sres.Content, "[subagent-6]\ndone:t6") {
		t.Fatalf("unexpected spawn_agent result: res=%+v tasks=%v", sres, gotSubTasks)
	}

	// 4. spawn_agent surfaces runner error
	subErr = errors.New("boom")
	serr := mustExec(t, exec, "spawn_agent", map[string]any{"task": "single"})
	if !serr.IsError || !strings.Contains(serr.Content, "boom") {
		t.Fatalf("expected spawn_agent error, got %+v", serr)
	}
}

func TestWebHelpersAndSSRFEdgeCases(t *testing.T) {
	// htmlToText strips script/style and decodes entities
	html := `<html><head><style>body{color:red}</style><script>alert(1)</script></head><body><h1>Hello &amp; Welcome</h1><p>Line &lt;1&gt;</p></body></html>`
	plain := htmlToText(html)
	if strings.Contains(plain, "alert") || strings.Contains(plain, "color:red") || !strings.Contains(plain, "Hello & Welcome") || !strings.Contains(plain, "Line <1>") {
		t.Fatalf("unexpected htmlToText: %q", plain)
	}

	// Blocked hosts & IPs
	for _, host := range []string{"localhost", "foo.localhost", "metadata.google.internal", "169.254.169.254", "0177.0.0.1", "2130706433", "[::1]", "[::ffff:127.0.0.1]", "[64:ff9b::10.0.0.1]"} {
		if !IsBlockedHost(host) {
			t.Fatalf("expected IsBlockedHost(%q) = true", host)
		}
	}
	if IsBlockedHost("example.com") {
		t.Fatalf("example.com should not be blocked")
	}
	if IsBlockedIP(net.ParseIP("93.184.216.34")) {
		t.Fatalf("public IP should not be blocked")
	}
	if !IsBlockedIP(net.ParseIP("10.0.0.5")) || !IsBlockedIP(net.ParseIP("100.64.0.1")) {
		t.Fatalf("private/CGNAT IPs should be blocked")
	}
}

func TestWebSearchParserSkillsAndTrustGatedHooks(t *testing.T) {
	// 1. DuckDuckGo HTML parsing + uddg redirect unwrapping
	sampleHTML := `<div class="result">
		<a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fgo.dev%2Fdoc%2F">Go <b>Documentation</b></a>
		<a class="result__snippet">Official Go &amp; stdlib docs.</a>
	</div>`
	hits := ParseDuckDuckGo(sampleHTML)
	if len(hits) != 1 || hits[0].URL != "https://go.dev/doc/" || hits[0].Title != "Go Documentation" || !strings.Contains(hits[0].Snippet, "Official Go & stdlib") {
		t.Fatalf("unexpected ParseDuckDuckGo hits: %+v", hits)
	}

	// 2. Agent Skills: global + project override + bundled resource sandboxing
	exec, guard, cwd, home := newTestExecutor(t, config.ModeBuild, true, nil, nil)
	_ = os.MkdirAll(filepath.Join(home, "skills"), 0o755)
	_ = os.WriteFile(filepath.Join(home, "skills", "review.md"), []byte("---\nname: review\ndescription: global review\n---\nglobal body"), 0o644)
	_ = os.MkdirAll(filepath.Join(cwd, ".forge", "skills", "review", "refs"), 0o755)
	_ = os.WriteFile(filepath.Join(cwd, ".forge", "skills", "review", "SKILL.md"), []byte("---\nname: review\ndescription: project review\n---\nproject instructions"), 0o644)
	_ = os.WriteFile(filepath.Join(cwd, ".forge", "skills", "review", "refs", "checklist.txt"), []byte("check-1\ncheck-2"), 0o644)

	skills := LoadSkills(cwd, home)
	if len(skills) != 1 || skills[0].Source != "project" || !strings.Contains(SkillIndexText(skills), "project review") {
		t.Fatalf("unexpected skills loaded: %+v", skills)
	}
	sres := mustExec(t, exec, "use_skill", map[string]any{"name": "review"})
	if sres.IsError || !strings.Contains(sres.Content, "project instructions") || !strings.Contains(sres.Content, "refs/checklist.txt") {
		t.Fatalf("use_skill body failed: %+v", sres)
	}
	rres := mustExec(t, exec, "use_skill", map[string]any{"name": "review", "resource": "refs/checklist.txt"})
	if rres.IsError || !strings.Contains(rres.Content, "check-1") {
		t.Fatalf("use_skill resource failed: %+v", rres)
	}
	escRes := mustExec(t, exec, "use_skill", map[string]any{"name": "review", "resource": "../../../etc/passwd"})
	if !escRes.IsError {
		t.Fatalf("expected resource path traversal error, got %+v", escRes)
	}

	// 3. Project hooks.json SHA-256 trust gate + PreToolUse block + PostToolUse note
	blockCmd := "echo blocked-by-hook >&2 && exit 1"
	postCmd := "echo post-hook-ran"
	if runtime.GOOS == "windows" {
		blockCmd = "echo blocked-by-hook 1>&2 & exit /b 1"
		postCmd = "echo post-hook-ran"
	}
	hooksJSON := `{"PreToolUse":[{"matcher":"write_file","command":` + string(mustJSON(blockCmd)) + `}],"PostToolUse":[{"matcher":"read_file","command":` + string(mustJSON(postCmd)) + `}]}`
	_ = os.MkdirAll(filepath.Join(cwd, ".forge"), 0o755)
	_ = os.WriteFile(filepath.Join(cwd, ".forge", "hooks.json"), []byte(hooksJSON), 0o644)
	_ = os.WriteFile(filepath.Join(cwd, "note.txt"), []byte("hello"), 0o644)

	// Untrusted project hooks must NOT execute
	if ProjectHooksTrusted(*guard.Cfg) {
		t.Fatalf("expected untrusted project hooks initially")
	}
	wUntrusted := mustExec(t, exec, "write_file", map[string]any{"path": "ok.txt", "content": "1"})
	if wUntrusted.IsError {
		t.Fatalf("untrusted hook should not block write_file: %+v", wUntrusted)
	}

	// Trust project hooks -> PreToolUse blocks write_file, PostToolUse annotates read_file
	if !TrustProjectHooks(*guard.Cfg) || !ProjectHooksTrusted(*guard.Cfg) {
		t.Fatalf("TrustProjectHooks failed")
	}
	wBlocked := mustExec(t, exec, "write_file", map[string]any{"path": "ok2.txt", "content": "2"})
	if !wBlocked.IsError || !strings.Contains(wBlocked.Content, "blocked-by-hook") {
		t.Fatalf("expected PreToolUse hook block, got %+v", wBlocked)
	}
	rPost := mustExec(t, exec, "read_file", map[string]any{"path": "note.txt"})
	if rPost.IsError || !strings.Contains(rPost.Content, "post-hook-ran") {
		t.Fatalf("expected PostToolUse annotation, got %+v", rPost)
	}

	// Tampering hooks.json invalidates trust automatically
	_ = os.WriteFile(filepath.Join(cwd, ".forge", "hooks.json"), []byte(hooksJSON+"\n "), 0o644)
	if ProjectHooksTrusted(*guard.Cfg) {
		t.Fatalf("tampered hooks.json should invalidate trust")
	}
}

func mustJSON(s string) []byte {
	b, _ := json.Marshal(s)
	return b
}
