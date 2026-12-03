package diff

import (
	"strings"
	"testing"
)

func TestUnifiedAndColorize(t *testing.T) {
	oldText := "package main\n\nfunc main() {\n\tprintln(\"hi\")\n}\n"
	newText := "package main\n\nfunc main() {\n\tprintln(\"hello\")\n\tprintln(\"forge\")\n}\n"

	u := Unified("main.go", oldText, newText, 2)
	if !strings.Contains(u, "--- a/main.go") || !strings.Contains(u, "+++ b/main.go") {
		t.Fatalf("missing unified header:\n%s", u)
	}
	if !strings.Contains(u, "-\tprintln(\"hi\")") {
		t.Fatalf("expected deletion in diff:\n%s", u)
	}
	added, removed := Stats(u)
	if added != 2 || removed != 1 {
		t.Fatalf("expected +2 -1, got +%d -%d", added, removed)
	}
	colored := Colorize(u)
	if !strings.Contains(colored, "\x1b[32m+") || !strings.Contains(colored, "\x1b[31m-") || !strings.Contains(colored, "\x1b[36m@@") {
		t.Fatalf("expected ANSI colors in colorized diff:\n%q", colored)
	}
}
