package snapshot

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestGitAndCopySnapshots(t *testing.T) {
	// 1. Copy snapshot mode (non-git)
	nonGit := t.TempDir()
	home1 := t.TempDir()
	f := filepath.Join(nonGit, "a.txt")
	_ = os.WriteFile(f, []byte("v1"), 0o644)

	store1 := NewStore(nonGit, home1, "sess-1")
	if store1.IsGit() {
		t.Fatal("expected non-git dir")
	}
	s1, err := store1.Create("before write")
	if err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(f, []byte("v2"), 0o644)
	_ = os.WriteFile(filepath.Join(nonGit, "extra.txt"), []byte("new"), 0o644)

	msg, err := store1.Restore(s1.ID)
	if err != nil {
		t.Fatalf("restoreCopy: %v", err)
	}
	if !strings.Contains(msg, "删除 1 个") {
		t.Fatalf("expected extra file deleted, got %s", msg)
	}
	got, _ := os.ReadFile(f)
	if string(got) != "v1" {
		t.Fatalf("expected v1, got %q", string(got))
	}
	if _, err := os.Stat(filepath.Join(nonGit, "extra.txt")); !os.IsNotExist(err) {
		t.Fatal("extra.txt should be deleted")
	}

	// 2. Git shadow ref mode
	repo := t.TempDir()
	home2 := t.TempDir()
	gitRun := func(args ...string) string {
		c := exec.Command("git", args...)
		c.Dir = repo
		out, err := c.CombinedOutput()
		if err != nil {
			t.Fatalf("git %v failed: %v\n%s", args, err, string(out))
		}
		return string(out)
	}
	gitRun("init")
	gitRun("config", "user.email", "test@example.com")
	gitRun("config", "user.name", "Test")
	_ = os.WriteFile(filepath.Join(repo, ".gitignore"), []byte(".env\n"), 0o644)
	_ = os.WriteFile(filepath.Join(repo, "app.go"), []byte("package main\n"), 0o644)
	_ = os.WriteFile(filepath.Join(repo, ".env"), []byte("KEY=v1\r\n"), 0o644)
	gitRun("add", ".gitignore", "app.go")
	gitRun("commit", "-m", "init")

	logBefore := gitRun("log", "--oneline")

	store2 := NewStore(repo, home2, "sess-2")
	if !store2.IsGit() {
		t.Fatal("expected git repo")
	}
	gs, err := store2.Create("edit app")
	if err != nil {
		t.Fatalf("createGit: %v", err)
	}
	_ = os.WriteFile(filepath.Join(repo, "app.go"), []byte("broken\n"), 0o644)
	_ = os.WriteFile(filepath.Join(repo, ".env"), []byte("KEY=broken\n"), 0o644)
	_ = os.WriteFile(filepath.Join(repo, "junk.go"), []byte("junk\n"), 0o644)

	msg2, err := store2.Restore(gs.ID)
	if err != nil {
		t.Fatalf("restoreGit: %v", err)
	}
	if !strings.Contains(msg2, "已回到快照") {
		t.Fatalf("unexpected msg: %s", msg2)
	}
	appBytes, _ := os.ReadFile(filepath.Join(repo, "app.go"))
	if string(appBytes) != "package main\n" {
		t.Fatalf("expected restored app.go, got %q", string(appBytes))
	}
	envBytes, _ := os.ReadFile(filepath.Join(repo, ".env"))
	if string(envBytes) != "KEY=v1\r\n" {
		t.Fatalf("expected CRLF-faithful .env, got %q", string(envBytes))
	}
	if _, err := os.Stat(filepath.Join(repo, "junk.go")); !os.IsNotExist(err) {
		t.Fatal("junk.go should be deleted")
	}
	if gitRun("log", "--oneline") != logBefore {
		t.Fatal("git log must remain unpolluted")
	}
}
