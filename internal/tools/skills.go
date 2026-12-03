package tools

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"

	"github.com/Mirelth/Mirelth-Forge/internal/security"
	"github.com/Mirelth/Mirelth-Forge/internal/textutil"
	synth "github.com/Mirelth/Mirelth-Synth/v8/synth/pkg"
)

const (
	skillMaxBodyBytes     = 40_000
	skillMaxResourceBytes = 100_000
)

var skillNameRe = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]*$`)

// SkillSpec describes a discoverable Agent Skill from ~/.forge/skills or <cwd>/.forge/skills.
type SkillSpec struct {
	Name        string
	Description string
	File        string
	Dir         string // non-empty for directory-based skills with bundled resources
	Source      string // "global" | "project"
}

func parseSkillFrontmatter(raw string) (name, desc, body string) {
	text := strings.TrimPrefix(strings.ReplaceAll(raw, "\r\n", "\n"), "\ufeff")
	if !strings.HasPrefix(text, "---\n") {
		return "", "", strings.TrimSpace(text)
	}
	rest := text[4:]
	end := strings.Index(rest, "\n---")
	if end < 0 {
		return "", "", strings.TrimSpace(text)
	}
	head := rest[:end]
	body = strings.TrimSpace(rest[end+4:])
	for _, line := range strings.Split(head, "\n") {
		k, v, ok := strings.Cut(strings.TrimSpace(line), ":")
		if !ok {
			continue
		}
		k = strings.ToLower(strings.TrimSpace(k))
		v = strings.Trim(strings.TrimSpace(v), `"'`)
		switch k {
		case "name":
			name = v
		case "description":
			desc = v
		}
	}
	return name, desc, body
}

func readSkillSpec(file, dir, fallbackName, source string) (SkillSpec, bool) {
	raw, err := os.ReadFile(file)
	if err != nil {
		return SkillSpec{}, false
	}
	txt := strings.TrimSpace(string(raw))
	if txt == "" {
		return SkillSpec{}, false
	}
	name, desc, body := parseSkillFrontmatter(txt)
	finalName := strings.ToLower(strings.TrimSpace(name))
	if finalName == "" {
		finalName = strings.ToLower(strings.TrimSpace(fallbackName))
	}
	if !skillNameRe.MatchString(finalName) {
		return SkillSpec{}, false
	}
	if desc == "" {
		firstLine := strings.SplitN(body, "\n", 2)[0]
		firstLine = strings.TrimSpace(strings.TrimPrefix(firstLine, "#"))
		if trunc, ok := textutil.TruncateRunes(firstLine, 120); ok {
			firstLine = trunc
		}
		desc = firstLine
	}
	return SkillSpec{
		Name:        finalName,
		Description: desc,
		File:        file,
		Dir:         dir,
		Source:      source,
	}, true
}

// LoadSkills merges global (~/.forge/skills) and project (<cwd>/.forge/skills) skills,
// with project skills taking precedence on name collisions.
func LoadSkills(cwd, dataDir string) []SkillSpec {
	roots := []struct {
		dir    string
		source string
	}{
		{dir: filepath.Join(dataDir, "skills"), source: "global"},
		{dir: filepath.Join(cwd, ".forge", "skills"), source: "project"},
	}
	byName := map[string]SkillSpec{}
	for _, root := range roots {
		if root.dir == "" {
			continue
		}
		entries, err := os.ReadDir(root.dir)
		if err != nil {
			continue
		}
		for _, e := range entries {
			if e.IsDir() {
				skillDir := filepath.Join(root.dir, e.Name())
				skillFile := filepath.Join(skillDir, "SKILL.md")
				if spec, ok := readSkillSpec(skillFile, skillDir, e.Name(), root.source); ok {
					byName[spec.Name] = spec
				}
			} else if strings.HasSuffix(strings.ToLower(e.Name()), ".md") {
				base := strings.TrimSuffix(e.Name(), filepath.Ext(e.Name()))
				if spec, ok := readSkillSpec(filepath.Join(root.dir, e.Name()), "", base, root.source); ok {
					byName[spec.Name] = spec
				}
			}
		}
	}
	out := make([]SkillSpec, 0, len(byName))
	for _, s := range byName {
		out = append(out, s)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out
}

// SkillIndexText renders progressive-disclosure skill metadata for the system prompt.
func SkillIndexText(skills []SkillSpec) string {
	if len(skills) == 0 {
		return ""
	}
	lines := make([]string, 0, len(skills)+3)
	lines = append(lines, "<skills>",
		"Available skills. When a task matches a skill description, call use_skill with its name to load the full instructions BEFORE acting.")
	for _, s := range skills {
		lines = append(lines, fmt.Sprintf("- %s: %s", s.Name, s.Description))
	}
	lines = append(lines, "</skills>")
	return strings.Join(lines, "\n")
}

func listSkillResources(skillDir string) []string {
	if skillDir == "" {
		return nil
	}
	var out []string
	_ = filepath.WalkDir(skillDir, func(p string, d os.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return nil
		}
		if len(out) >= 40 {
			return filepath.SkipAll
		}
		rel, rerr := filepath.Rel(skillDir, p)
		if rerr != nil {
			return nil
		}
		rel = filepath.ToSlash(rel)
		if strings.EqualFold(rel, "SKILL.md") {
			return nil
		}
		out = append(out, rel)
		return nil
	})
	sort.Strings(out)
	return out
}

func newUseSkillTool(cwd, dataDir string) *simpleTool {
	return &simpleTool{
		name:     "use_skill",
		desc:     "按需加载指定 Agent Skill 的完整指令（SKILL.md），或读取该技能目录内的附带参考/脚本资源。",
		readOnly: true,
		params:   json.RawMessage(`{"type":"object","properties":{"name":{"type":"string","description":"技能名称"},"resource":{"type":"string","description":"可选：技能目录内的相对资源路径"}},"required":["name"]}`),
		fn: func(_ context.Context, args map[string]any) (*synth.ToolResult, error) {
			name, _ := strArg(args, "name")
			name = strings.ToLower(strings.TrimSpace(name))
			if name == "" {
				return synth.NewToolErrorResult("缺少 name 参数"), nil
			}
			skills := LoadSkills(cwd, dataDir)
			var found *SkillSpec
			for i := range skills {
				if skills[i].Name == name {
					found = &skills[i]
					break
				}
			}
			if found == nil {
				var avail []string
				for _, s := range skills {
					avail = append(avail, s.Name)
				}
				return synth.NewToolErrorResult(fmt.Sprintf("未找到技能 %q（可用：%s）", name, strings.Join(avail, ", "))), nil
			}

			if resRel, _ := strArg(args, "resource"); strings.TrimSpace(resRel) != "" {
				if found.Dir == "" {
					return synth.NewToolErrorResult("该技能为单文件形式，没有附带资源目录"), nil
				}
				abs, err := security.ResolveWithin(found.Dir, resRel)
				if err != nil {
					return synth.NewToolErrorResult(err.Error()), nil
				}
				raw, err := os.ReadFile(abs)
				if err != nil {
					return synth.NewToolErrorResult("读取技能资源失败：" + err.Error()), nil
				}
				if security.IsBinary(raw) {
					return synth.NewToolErrorResult("技能资源为二进制文件，无法按文本读取：" + resRel), nil
				}
				txt := string(raw)
				if trunc, ok := textutil.TruncateBytes(txt, skillMaxResourceBytes); ok {
					txt = trunc + "\n…(资源已截断)"
				}
				return synth.NewToolResult(fmt.Sprintf("# skill:%s/%s\n\n%s", found.Name, filepath.ToSlash(resRel), txt)), nil
			}

			raw, err := os.ReadFile(found.File)
			if err != nil {
				return synth.NewToolErrorResult("读取技能失败：" + err.Error()), nil
			}
			_, _, body := parseSkillFrontmatter(string(raw))
			if trunc, ok := textutil.TruncateBytes(body, skillMaxBodyBytes); ok {
				body = trunc + "\n…(技能正文已截断)"
			}
			var sb strings.Builder
			fmt.Fprintf(&sb, "# Skill: %s (%s)\n\n%s", found.Name, found.Source, body)
			if resources := listSkillResources(found.Dir); len(resources) > 0 {
				sb.WriteString("\n\n## Bundled Resources (call use_skill with resource=...)\n")
				for _, r := range resources {
					sb.WriteString("- " + r + "\n")
				}
			}
			return synth.NewToolResult(strings.TrimRight(sb.String(), "\n")), nil
		},
	}
}
