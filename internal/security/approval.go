package security

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strings"
	"sync"

	"github.com/Mirelth/Mirelth-Forge/internal/config"
)

type RuleScope string

const (
	ScopeSession RuleScope = "session"
	ScopeGlobal  RuleScope = "global"
	ScopeProject RuleScope = "project"
)

type ApprovalRule struct {
	Tool    string    `json:"tool"`
	Pattern string    `json:"pattern"`
	Label   string    `json:"label"`
	Scope   RuleScope `json:"scope,omitempty"`
}

var subcommandTools = map[string]bool{
	"git": true, "npm": true, "pnpm": true, "yarn": true, "docker": true,
	"kubectl": true, "cargo": true, "pip": true, "pip3": true, "brew": true,
	"apt": true, "systemctl": true, "go": true,
}

var writeTools = map[string]bool{
	"write_file": true, "edit_file": true, "apply_patch": true,
}

func normalizeSpaces(s string) string {
	return strings.Join(strings.Fields(strings.TrimSpace(s)), " ")
}

func globToRegExp(pattern string) (*regexp.Regexp, error) {
	var out strings.Builder
	out.WriteByte('^')
	for i := 0; i < len(pattern); i++ {
		c := pattern[i]
		switch c {
		case '*':
			if i+1 < len(pattern) && pattern[i+1] == '*' {
				out.WriteString(".*")
				i++
			} else {
				out.WriteString(`[^/]*`)
			}
		case '?':
			out.WriteString(`[^/]`)
		default:
			if strings.ContainsRune(`.+^${}()|[]\`, rune(c)) {
				out.WriteByte('\\')
			}
			out.WriteByte(c)
		}
	}
	out.WriteByte('$')
	return regexp.Compile(out.String())
}

func GlobMatch(pattern, value string) bool {
	re, err := globToRegExp(pattern)
	if err != nil {
		return false
	}
	return re.MatchString(value)
}

func bashPattern(subject string) string {
	posix := AnalyzeCommand(subject, "linux")
	cmd := AnalyzeCommand(subject, "windows")
	if posix.HasOperators || cmd.HasOperators || len(posix.Tokens) == 0 {
		return ""
	}
	head := posix.Tokens[0]
	if len(posix.Tokens) > 1 && !strings.HasPrefix(posix.Tokens[1], "-") {
		return head + " " + posix.Tokens[1] + "*"
	}
	if subcommandTools[head] {
		return subject
	}
	return head + "*"
}

func writeSubject(args map[string]any) string {
	raw, _ := args["path"].(string)
	unified := strings.ReplaceAll(raw, `\`, "/")
	norm := path.Clean(unified)
	norm = strings.TrimPrefix(norm, "./")
	norm = strings.TrimRight(norm, "/")
	if norm == "." {
		return ""
	}
	return norm
}

func outsideWorkspace(subject string) bool {
	if subject == ".." || strings.HasPrefix(subject, "../") || strings.HasPrefix(subject, "/") {
		return true
	}
	if len(subject) >= 2 && ((subject[0] >= 'A' && subject[0] <= 'Z') || (subject[0] >= 'a' && subject[0] <= 'z')) && subject[1] == ':' {
		return true
	}
	return strings.HasPrefix(subject, "//")
}

func RuleFor(name string, args map[string]any) *ApprovalRule {
	switch {
	case name == "bash":
		cmd, _ := args["command"].(string)
		pat := bashPattern(normalizeSpaces(cmd))
		if pat == "" {
			return nil
		}
		return &ApprovalRule{Tool: "bash", Pattern: pat, Label: "bash:" + pat, Scope: ScopeSession}
	case name == "apply_patch":
		return nil
	case writeTools[name]:
		sub := writeSubject(args)
		if sub == "" || outsideWorkspace(sub) {
			return nil
		}
		dir := path.Dir(sub)
		pat := sub
		if dir != "." && dir != "" {
			pat = dir + "/**"
		}
		return &ApprovalRule{Tool: "write", Pattern: pat, Label: "write:" + pat, Scope: ScopeSession}
	case strings.HasPrefix(name, "mcp__"):
		return &ApprovalRule{Tool: "mcp", Pattern: name, Label: "mcp:" + name, Scope: ScopeSession}
	default:
		return &ApprovalRule{Tool: name, Pattern: "*", Label: name + ":*", Scope: ScopeSession}
	}
}

func ParseRule(text string) (*ApprovalRule, error) {
	raw := strings.TrimSpace(text)
	if raw == "" {
		return nil, fmt.Errorf("规则不能为空")
	}
	idx := strings.IndexByte(raw, ':')
	if idx <= 0 {
		pat := bashPattern(normalizeSpaces(raw))
		if pat == "" {
			return nil, fmt.Errorf("复合命令不能记为授权规则")
		}
		return &ApprovalRule{Tool: "bash", Pattern: pat, Label: "bash:" + pat}, nil
	}
	tool := strings.TrimSpace(raw[:idx])
	pat := strings.TrimSpace(raw[idx+1:])
	if pat == "" {
		return nil, fmt.Errorf("规则模式不能为空")
	}
	if tool == "bash" {
		if AnalyzeCommand(pat, "linux").HasOperators || AnalyzeCommand(pat, "windows").HasOperators {
			return nil, fmt.Errorf("bash 规则不能包含 shell 操作符")
		}
	}
	return &ApprovalRule{Tool: tool, Pattern: pat, Label: tool + ":" + pat}, nil
}

func ruleToolMatches(ruleTool, name string) bool {
	if ruleTool == name {
		return true
	}
	if ruleTool == "write" {
		return writeTools[name]
	}
	if ruleTool == "mcp" {
		return strings.HasPrefix(name, "mcp__")
	}
	return false
}

func subjectFor(name string, args map[string]any) string {
	if name == "bash" {
		cmd, _ := args["command"].(string)
		return normalizeSpaces(cmd)
	}
	if writeTools[name] {
		return writeSubject(args)
	}
	return name
}

// Policy manages session and persisted approval rules.
type Policy struct {
	mu    sync.RWMutex
	mode  config.ApprovalMode
	rules []ApprovalRule
}

func NewPolicy(mode config.ApprovalMode) *Policy {
	return &Policy{mode: mode}
}

func (p *Policy) Mode() config.ApprovalMode {
	p.mu.RLock()
	defer p.mu.RUnlock()
	return p.mode
}

func (p *Policy) SetMode(mode config.ApprovalMode) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.mode = mode
}

func (p *Policy) Needs(name string, args map[string]any, readOnly bool) bool {
	p.mu.RLock()
	mode := p.mode
	p.mu.RUnlock()
	if mode == config.ApprovalNever {
		return false
	}
	if mode == config.ApprovalAll {
		return true
	}
	if readOnly {
		return false
	}
	return !p.Matches(name, args)
}

func (p *Policy) Matches(name string, args map[string]any) bool {
	sub := subjectFor(name, args)
	if name == "bash" && (AnalyzeCommand(sub, "linux").HasOperators || AnalyzeCommand(sub, "windows").HasOperators) {
		return false
	}
	if writeTools[name] && outsideWorkspace(sub) {
		return false
	}
	p.mu.RLock()
	defer p.mu.RUnlock()
	for _, r := range p.rules {
		if ruleToolMatches(r.toolOrLabel(), name) && GlobMatch(r.Pattern, sub) {
			return true
		}
	}
	return false
}

func (r ApprovalRule) toolOrLabel() string {
	return r.Tool
}

func (p *Policy) Remember(rule ApprovalRule) {
	p.mu.Lock()
	defer p.mu.Unlock()
	for i, existing := range p.rules {
		if existing.Label == rule.Label {
			p.rules[i] = rule
			return
		}
	}
	p.rules = append(p.rules, rule)
}

func (p *Policy) Forget(label string) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	for i, r := range p.rules {
		if r.Label == label {
			p.rules = append(p.rules[:i], p.rules[i+1:]...)
			return true
		}
	}
	return false
}

func (p *Policy) List() []ApprovalRule {
	p.mu.RLock()
	defer p.mu.RUnlock()
	out := make([]ApprovalRule, len(p.rules))
	copy(out, p.rules)
	return out
}

// ---- Persistent permissions (global + hash-trusted project) ----

type permFile struct {
	Rules []ApprovalRule `json:"rules"`
}

func globalPermPath(dataDir string) string {
	return filepath.Join(dataDir, "permissions.json")
}

func projectPermPath(cwd string) string {
	return filepath.Join(cwd, ".forge", "permissions.json")
}

func trustPermPath(dataDir string) string {
	return filepath.Join(dataDir, "trusted-permissions.json")
}

func projectPermHash(cwd string) (string, bool) {
	raw, err := os.ReadFile(projectPermPath(cwd))
	if err != nil {
		return "", false
	}
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:]), true
}

func trustKey(p string) string {
	if real, err := filepath.EvalSymlinks(p); err == nil {
		p = real
	}
	abs, err := filepath.Abs(p)
	if err != nil {
		return p
	}
	return abs
}

func ProjectPermissionsTrusted(cfg config.Config) bool {
	hash, exists := projectPermHash(cfg.Cwd)
	if !exists {
		return true
	}
	raw, err := os.ReadFile(trustPermPath(cfg.DataDir))
	if err != nil {
		return false
	}
	var m map[string]string
	if err := json.Unmarshal(raw, &m); err != nil {
		return false
	}
	return m[trustKey(projectPermPath(cfg.Cwd))] == hash
}

func TrustProjectPermissions(cfg config.Config) bool {
	hash, exists := projectPermHash(cfg.Cwd)
	if !exists {
		return false
	}
	m := map[string]string{}
	if raw, err := os.ReadFile(trustPermPath(cfg.DataDir)); err == nil {
		_ = json.Unmarshal(raw, &m)
	}
	m[trustKey(projectPermPath(cfg.Cwd))] = hash
	if err := os.MkdirAll(cfg.DataDir, 0o700); err != nil {
		return false
	}
	data, err := json.MarshalIndent(m, "", "  ")
	if err != nil {
		return false
	}
	return os.WriteFile(trustPermPath(cfg.DataDir), append(data, '\n'), 0o600) == nil
}

func readPermFile(file string, scope RuleScope) []ApprovalRule {
	raw, err := os.ReadFile(file)
	if err != nil {
		return nil
	}
	var pf permFile
	if err := json.Unmarshal(raw, &pf); err != nil {
		return nil
	}
	var valid []ApprovalRule
	for _, r := range pf.Rules {
		if r.Tool == "" || r.Pattern == "" {
			continue
		}
		if r.Tool == "bash" && (AnalyzeCommand(r.Pattern, "linux").HasOperators || AnalyzeCommand(r.Pattern, "windows").HasOperators) {
			continue
		}
		r.Label = r.Tool + ":" + r.Pattern
		r.Scope = scope
		valid = append(valid, r)
	}
	return valid
}

func (p *Policy) LoadPersistent(cfg config.Config) (skippedProject bool) {
	for _, r := range readPermFile(globalPermPath(cfg.DataDir), ScopeGlobal) {
		p.Remember(r)
	}
	if _, exists := projectPermHash(cfg.Cwd); exists {
		if !ProjectPermissionsTrusted(cfg) {
			return true
		}
		for _, r := range readPermFile(projectPermPath(cfg.Cwd), ScopeProject) {
			p.Remember(r)
		}
	}
	return false
}

func SavePersistentRule(cfg config.Config, scope RuleScope, rule ApprovalRule) error {
	if scope != ScopeGlobal && scope != ScopeProject {
		return fmt.Errorf("无效持久化作用域：%s", scope)
	}
	if rule.Tool == "" || rule.Pattern == "" {
		return fmt.Errorf("空规则不可持久化")
	}
	if rule.Tool == "bash" && (AnalyzeCommand(rule.Pattern, "linux").HasOperators || AnalyzeCommand(rule.Pattern, "windows").HasOperators) {
		return fmt.Errorf("含操作符的 bash 规则不可持久化")
	}
	rule.Label = rule.Tool + ":" + rule.Pattern
	rule.Scope = scope

	target := globalPermPath(cfg.DataDir)
	if scope == ScopeProject {
		target = projectPermPath(cfg.Cwd)
	}
	existing := readPermFile(target, scope)
	updated := false
	for i, r := range existing {
		if r.Label == rule.Label {
			existing[i] = rule
			updated = true
			break
		}
	}
	if !updated {
		existing = append(existing, rule)
	}
	if err := os.MkdirAll(filepath.Dir(target), 0o700); err != nil {
		return err
	}
	data, err := json.MarshalIndent(permFile{Rules: existing}, "", "  ")
	if err != nil {
		return err
	}
	if err := os.WriteFile(target, append(data, '\n'), 0o600); err != nil {
		return err
	}
	if scope == ScopeProject {
		TrustProjectPermissions(cfg)
	}
	return nil
}
