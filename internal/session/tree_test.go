package session

import (
	"strings"
	"testing"
)

func TestNonlinearSessionTreeAndSnapshotRollback(t *testing.T) {
	dir := t.TempDir()
	tree := NewTree(dir)

	n1 := tree.Append("user", "初始化项目", "", 0)
	n2 := tree.Append("assistant", "已写入 main.go", "", 1)
	n3 := tree.Append("user", "再加一个配置", "", 0)
	_ = tree.Append("assistant", "修改失败了", "", 2)

	if len(tree.ActivePath()) != 4 {
		t.Fatalf("expected 4 nodes on active path, got %d", len(tree.ActivePath()))
	}

	// Fork from n2 to try an alternative path
	if err := tree.Fork("exp", n2.ID); err != nil {
		t.Fatalf("Fork failed: %v", err)
	}
	tree.Append("user", "走另一条方案", "", 0)
	path := tree.ActivePath()
	if len(path) != 3 || path[0].ID != n1.ID || path[2].Content != "走另一条方案" {
		t.Fatalf("unexpected forked path: %+v", path)
	}

	// Checkout back to main and rollback to snapshot #2 (rewinds to n3)
	if err := tree.Checkout("main"); err != nil {
		t.Fatal(err)
	}
	newHead, err := tree.RollbackToSnapshot(2)
	if err != nil {
		t.Fatalf("RollbackToSnapshot: %v", err)
	}
	if newHead != n3.ID {
		t.Fatalf("expected rollback head %s, got %s", n3.ID, newHead)
	}
	if tree.Branches["undo-2"] == "" {
		t.Fatal("expected abandoned path preserved in undo-2 branch")
	}

	rendered := tree.RenderTree()
	if !strings.Contains(rendered, "<- HEAD") || !strings.Contains(rendered, "exp") {
		t.Fatalf("unexpected tree render:\n%s", rendered)
	}

	if err := tree.Save(dir); err != nil {
		t.Fatalf("Save: %v", err)
	}
	loaded, err := Load(dir, tree.ID)
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if loaded.HeadID != tree.HeadID {
		t.Fatalf("loaded head mismatch: %s != %s", loaded.HeadID, tree.HeadID)
	}
	if _, err := Load(dir, "../evil"); err == nil {
		t.Fatal("expected path traversal session id to be rejected")
	}
}
