package session

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

type Node struct {
	ID         string   `json:"id"`
	ParentID   string   `json:"parentId,omitempty"`
	Branch     string   `json:"branch"`
	Role       string   `json:"role"` // user | assistant | tool | info
	Content    string   `json:"content"`
	Reasoning  string   `json:"reasoning,omitempty"`
	SnapshotID int      `json:"snapshotId,omitempty"`
	Images     []string `json:"images,omitempty"`
	CreatedAt  int64    `json:"createdAt"`
}

type Tree struct {
	mu            sync.Mutex
	ID            string           `json:"id"`
	Title         string           `json:"title"`
	Cwd           string           `json:"cwd"`
	CurrentBranch string           `json:"currentBranch"`
	HeadID        string           `json:"headId,omitempty"`
	Branches      map[string]string `json:"branches"`
	Nodes         map[string]*Node  `json:"nodes"`
	Order         []string         `json:"order"`
	UsageInput    int              `json:"usageInput"`
	UsageOutput   int              `json:"usageOutput"`
	CreatedAt     int64            `json:"createdAt"`
	UpdatedAt     int64            `json:"updatedAt"`
	seq           int
}

func newID() string {
	var b [3]byte
	_, _ = rand.Read(b[:])
	return strconv.FormatInt(time.Now().UnixMilli(), 36) + "-" + hex.EncodeToString(b[:])
}

func IsValidID(id string) bool {
	if id == "" || id == "." || id == ".." || strings.Contains(id, "..") {
		return false
	}
	return !strings.ContainsAny(id, `/\`)
}

func NewTree(cwd string) *Tree {
	now := time.Now().UnixMilli()
	return &Tree{
		ID:            newID(),
		Title:         "新会话",
		Cwd:           cwd,
		CurrentBranch: "main",
		Branches:      map[string]string{"main": ""},
		Nodes:         map[string]*Node{},
		CreatedAt:     now,
		UpdatedAt:     now,
	}
}

func (t *Tree) Append(role, content, reasoning string, snapshotID int, images ...string) *Node {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.seq++
	id := fmt.Sprintf("n%d", t.seq)
	for t.Nodes[id] != nil {
		t.seq++
		id = fmt.Sprintf("n%d", t.seq)
	}
	n := &Node{
		ID:         id,
		ParentID:   t.HeadID,
		Branch:     t.CurrentBranch,
		Role:       role,
		Content:    content,
		Reasoning:  reasoning,
		SnapshotID: snapshotID,
		Images:     images,
		CreatedAt:  time.Now().UnixMilli(),
	}
	t.Nodes[id] = n
	t.Order = append(t.Order, id)
	t.HeadID = id
	if t.Branches == nil {
		t.Branches = map[string]string{}
	}
	t.Branches[t.CurrentBranch] = id
	if role == "user" && t.Title == "新会话" && strings.TrimSpace(content) != "" {
		line := strings.Join(strings.Fields(content), " ")
		if len([]rune(line)) > 40 {
			t.Title = string([]rune(line)[:40]) + "…"
		} else {
			t.Title = line
		}
	}
	t.UpdatedAt = time.Now().UnixMilli()
	return n
}

func (t *Tree) ActivePath() []*Node {
	t.mu.Lock()
	defer t.mu.Unlock()
	var path []*Node
	seen := map[string]bool{}
	cur := t.HeadID
	for cur != "" && !seen[cur] {
		seen[cur] = true
		n := t.Nodes[cur]
		if n == nil {
			break
		}
		path = append(path, n)
		cur = n.ParentID
	}
	for i, j := 0, len(path)-1; i < j; i, j = i+1, j-1 {
		path[i], path[j] = path[j], path[i]
	}
	return path
}

func (t *Tree) Fork(branchName, fromNodeID string) error {
	t.mu.Lock()
	defer t.mu.Unlock()
	branchName = strings.TrimSpace(branchName)
	if branchName == "" {
		return fmt.Errorf("分支名不能为空")
	}
	if _, exists := t.Branches[branchName]; exists {
		return fmt.Errorf("分支已存在：%s", branchName)
	}
	target := fromNodeID
	if target == "" {
		target = t.HeadID
	}
	if target != "" && t.Nodes[target] == nil {
		return fmt.Errorf("节点不存在：%s", target)
	}
	t.Branches[branchName] = target
	t.CurrentBranch = branchName
	t.HeadID = target
	t.UpdatedAt = time.Now().UnixMilli()
	return nil
}

func (t *Tree) Checkout(target string) error {
	t.mu.Lock()
	defer t.mu.Unlock()
	if head, ok := t.Branches[target]; ok {
		t.CurrentBranch = target
		t.HeadID = head
		t.UpdatedAt = time.Now().UnixMilli()
		return nil
	}
	if n := t.Nodes[target]; n != nil {
		t.CurrentBranch = n.Branch
		t.HeadID = n.ID
		t.Branches[n.Branch] = n.ID
		t.UpdatedAt = time.Now().UnixMilli()
		return nil
	}
	return fmt.Errorf("未找到分支或节点：%s", target)
}

// RollbackToSnapshot rewinds the active conversation head to right before the node
// that produced snapshotID (forking off an archive branch first if desired is preserved via Branches/Nodes).
func (t *Tree) RollbackToSnapshot(snapshotID int) (string, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if snapshotID <= 0 {
		return "", fmt.Errorf("无效快照编号")
	}
	var match *Node
	// Walk active path from Head backwards first
	cur := t.HeadID
	seen := map[string]bool{}
	for cur != "" && !seen[cur] {
		seen[cur] = true
		n := t.Nodes[cur]
		if n == nil {
			break
		}
		if n.SnapshotID == snapshotID {
			match = n
			break
		}
		cur = n.ParentID
	}
	if match == nil {
		for _, id := range t.Order {
			if n := t.Nodes[id]; n != nil && n.SnapshotID == snapshotID {
				match = n
				break
			}
		}
	}
	if match == nil {
		return "", fmt.Errorf("会话树中未关联快照 #%d", snapshotID)
	}
	// Preserve old head in an archive branch so nothing is ever lost
	if t.HeadID != "" && t.HeadID != match.ParentID {
		archive := fmt.Sprintf("undo-%d", snapshotID)
		if _, exists := t.Branches[archive]; !exists {
			t.Branches[archive] = t.HeadID
		}
	}
	t.HeadID = match.ParentID
	t.Branches[t.CurrentBranch] = match.ParentID
	t.UpdatedAt = time.Now().UnixMilli()
	return match.ParentID, nil
}

func (t *Tree) RenderTree() string {
	t.mu.Lock()
	defer t.mu.Unlock()
	if len(t.Nodes) == 0 {
		return fmt.Sprintf("分支 %s（空会话）", t.CurrentBranch)
	}
	children := map[string][]*Node{}
	var roots []*Node
	for _, id := range t.Order {
		n := t.Nodes[id]
		if n == nil {
			continue
		}
		if n.ParentID == "" {
			roots = append(roots, n)
		} else {
			children[n.ParentID] = append(children[n.ParentID], n)
		}
	}
	branchAt := map[string][]string{}
	for b, nid := range t.Branches {
		branchAt[nid] = append(branchAt[nid], b)
	}
	for k := range branchAt {
		sort.Strings(branchAt[k])
	}

	var sb strings.Builder
	sb.WriteString(fmt.Sprintf("当前分支: %s  HEAD: %s\n", t.CurrentBranch, t.HeadID))
	var walk func(n *Node, prefix string, last bool)
	walk = func(n *Node, prefix string, last bool) {
		conn := "├─ "
		nextPrefix := prefix + "│  "
		if last {
			conn = "└─ "
			nextPrefix = prefix + "   "
		}
		preview := strings.Join(strings.Fields(n.Content), " ")
		if len([]rune(preview)) > 36 {
			preview = string([]rune(preview)[:36]) + "…"
		}
		tags := ""
		if n.SnapshotID > 0 {
			tags += fmt.Sprintf(" [snap #%d]", n.SnapshotID)
		}
		if bs := branchAt[n.ID]; len(bs) > 0 {
			tags += fmt.Sprintf(" (%s)", strings.Join(bs, ","))
		}
		if n.ID == t.HeadID {
			tags += " <- HEAD"
		}
		sb.WriteString(fmt.Sprintf("%s%s%s [%s]%s %s\n", prefix, conn, n.ID, n.Role, tags, preview))
		kids := children[n.ID]
		for i, k := range kids {
			walk(k, nextPrefix, i == len(kids)-1)
		}
	}
	for i, r := range roots {
		walk(r, "", i == len(roots)-1)
	}
	return strings.TrimRight(sb.String(), "\n")
}

func (t *Tree) Save(dataDir string) error {
	if !IsValidID(t.ID) {
		return fmt.Errorf("无效会话 id：%s", t.ID)
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	t.UpdatedAt = time.Now().UnixMilli()
	dir := filepath.Join(dataDir, "sessions")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	data, err := json.MarshalIndent(t, "", "  ")
	if err != nil {
		return err
	}
	target := filepath.Join(dir, t.ID+".json")
	tmp := fmt.Sprintf("%s.%d.tmp", target, time.Now().UnixNano())
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, target)
}

func Load(dataDir, id string) (*Tree, error) {
	if !IsValidID(id) {
		return nil, fmt.Errorf("无效会话 id：%s", id)
	}
	raw, err := os.ReadFile(filepath.Join(dataDir, "sessions", id+".json"))
	if err != nil {
		return nil, err
	}
	var t Tree
	if err := json.Unmarshal(raw, &t); err != nil {
		return nil, err
	}
	if t.Branches == nil {
		t.Branches = map[string]string{"main": t.HeadID}
	}
	if t.Nodes == nil {
		t.Nodes = map[string]*Node{}
	}
	t.seq = len(t.Nodes)
	return &t, nil
}
