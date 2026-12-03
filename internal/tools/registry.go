package tools

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"github.com/Mirelth/Mirelth-Forge/internal/config"
	"github.com/Mirelth/Mirelth-Forge/internal/diff"
	"github.com/Mirelth/Mirelth-Forge/internal/mcpext"
	"github.com/Mirelth/Mirelth-Forge/internal/security"
	"github.com/Mirelth/Mirelth-Forge/internal/snapshot"
	"github.com/Mirelth/Mirelth-Forge/internal/team"
	"github.com/Mirelth/Mirelth-Forge/internal/textutil"
	synth "github.com/Mirelth/Mirelth-Synth/v8/synth/pkg"
)

type ApprovalChoice string

const (
	ChoiceYes     ApprovalChoice = "yes"
	ChoiceNo      ApprovalChoice = "no"
	ChoiceAlways  ApprovalChoice = "always"  // session
	ChoicePersist ApprovalChoice = "persist" // save permanently to permissions.json
)

type ApprovalPrompt struct {
	ToolName string
	Detail   string
	Preview  string // colored unified diff or command
	Rule     *security.ApprovalRule
}

type ConfirmFunc func(req ApprovalPrompt) ApprovalChoice

type Guard struct {
	mu               sync.Mutex
	Cfg              *config.Config
	Policy           *security.Policy
	Snapshots        *snapshot.Store
	Locks            *synth.FileLockManager
	globalMu         sync.Mutex
	Confirm          ConfirmFunc
	OnSnapshot       func(snap *snapshot.Snapshot)
	SubagentRunner   func(ctx context.Context, prompts []string) ([]string, error)
	SubagentDispatch func(ctx context.Context, tasks []team.SubagentTask) ([]team.SubagentResult, error)
	AnalyzeImage     func(ctx context.Context, path, question string) (string, error)
	TeamBoard        *team.Board
	LastSnapshot     int
}

func (g *Guard) ResetLastSnapshot() {
	g.mu.Lock()
	g.LastSnapshot = 0
	g.mu.Unlock()
}

func (g *Guard) LastSnapshotID() int {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.LastSnapshot
}

func BuildDiffPreview(cwd, toolName string, args map[string]any) (detail string, preview string) {
	switch toolName {
	case "bash":
		cmd, _ := strArg(args, "command")
		return cmd, "$ " + cmd
	case "write_file":
		target, _ := strArg(args, "path")
		content, _ := strArg(args, "content")
		oldText := ""
		if abs, err := security.ResolveWithin(cwd, target); err == nil {
			if raw, err := os.ReadFile(abs); err == nil {
				oldText = string(raw)
			}
		}
		u := diff.Unified(target, oldText, content, 2)
		if u == "" {
			return target, "(无内容变化)"
		}
		return target, diff.Colorize(u)
	case "edit_file":
		target, _ := strArg(args, "path")
		oldStr, _ := strArg(args, "old_str")
		newStr, _ := strArg(args, "new_str")
		if abs, err := security.ResolveWithin(cwd, target); err == nil {
			if raw, err := os.ReadFile(abs); err == nil {
				upd, _, errMsg := computeEditResult(string(raw), oldStr, newStr, boolArg(args, "replace_all"))
				if errMsg == "" {
					if u := diff.Unified(target, string(raw), upd, 2); u != "" {
						return target, diff.Colorize(u)
					}
				}
			}
		}
		return target, diff.Colorize(fmt.Sprintf("--- a/%s\n+++ b/%s\n-%s\n+%s", target, target, oldStr, newStr))
	case "apply_patch":
		patch, _ := strArg(args, "patch")
		return "patch", diff.Colorize(patch)
	default:
		p, _ := strArg(args, "path")
		if p == "" {
			p = toolName
		}
		return p, ""
	}
}

type guardedTool struct {
	inner    synth.Tool
	readOnly bool
	guard    *Guard
}

func (g *guardedTool) Name() string                { return g.inner.Name() }
func (g *guardedTool) Description() string         { return g.inner.Description() }
func (g *guardedTool) Parameters() json.RawMessage { return g.inner.Parameters() }

func (g *guardedTool) isEffectiveReadOnly(args map[string]any) bool {
	if g.readOnly {
		return true
	}
	if g.inner.Name() == "bash" {
		cmd, _ := strArg(args, "command")
		return !security.BashNeedsSnapshot(cmd)
	}
	return false
}

func (g *guardedTool) Execute(ctx context.Context, raw json.RawMessage) (*synth.ToolResult, error) {
	args := map[string]any{}
	if len(raw) > 0 {
		_ = json.Unmarshal(raw, &args)
	}
	name := g.inner.Name()
	effReadOnly := g.isEffectiveReadOnly(args)

	// 1. Plan/Build Mode Gate
	if g.guard.Cfg.Mode == config.ModePlan && !effReadOnly {
		return synth.NewToolErrorResult(fmt.Sprintf(
			"当前处于 Plan（只读规划）模式，禁止执行写操作或有副作用命令 %s。请先向用户说明计划，并让用户执行 /build 切换到 Build 模式后再修改。",
			name,
		)), nil
	}

	// 2. Approval check (readOnly argument uses declared readOnly; approval mode "writes" skips readOnly tools)
	if g.guard.Policy.Needs(name, args, g.readOnly) {
		detail, preview := BuildDiffPreview(g.guard.Cfg.Cwd, name, args)
		rule := security.RuleFor(name, args)
		choice := ChoiceNo
		if g.guard.Confirm != nil {
			choice = g.guard.Confirm(ApprovalPrompt{
				ToolName: name,
				Detail:   detail,
				Preview:  preview,
				Rule:     rule,
			})
		}
		switch choice {
		case ChoiceNo:
			return synth.NewToolErrorResult("用户拒绝了此工具调用。不要假定它已执行，请说明或换一种方式。"), nil
		case ChoiceAlways:
			if rule != nil {
				g.guard.Policy.Remember(*rule)
			}
		case ChoicePersist:
			if rule != nil {
				g.guard.Policy.Remember(*rule)
				_ = security.SavePersistentRule(*g.guard.Cfg, security.ScopeProject, *rule)
			}
		}
	}

	// 2.5 PreToolUse Hooks (global + SHA-256 trusted project hooks.json)
	if g.guard != nil && g.guard.Cfg != nil {
		if pre := RunToolHooks(ctx, *g.guard.Cfg, HookPreToolUse, name, args, ""); pre.Blocked {
			return synth.NewToolErrorResult("PreToolUse hook 拦截了工具 " + name + "：" + pre.Message), nil
		}
	}

	// 3. Acquire lock BEFORE creating snapshot so parallel workers never snapshot half-written state
	if !effReadOnly && g.guard.Locks != nil {
		if name == "write_file" || name == "edit_file" {
			if target, _ := strArg(args, "path"); target != "" {
				if abs, err := security.ResolveWithin(g.guard.Cfg.Cwd, target); err == nil {
					g.guard.Locks.Acquire(abs)
					defer g.guard.Locks.Release(abs)
				}
			}
		} else {
			g.guard.globalMu.Lock()
			defer g.guard.globalMu.Unlock()
		}
	}

	if snapshot.ShouldSnapshot(name, args) && g.guard.Snapshots != nil {
		detail, _ := BuildDiffPreview(g.guard.Cfg.Cwd, name, args)
		label := strings.TrimSpace(name + " " + detail)
		if trunc, ok := textutil.TruncateRunes(label, 60); ok {
			label = trunc
		}
		if snap, err := g.guard.Snapshots.Create(label); err == nil && snap != nil {
			g.guard.mu.Lock()
			g.guard.LastSnapshot = snap.ID
			g.guard.mu.Unlock()
			if g.guard.OnSnapshot != nil {
				g.guard.OnSnapshot(snap)
			}
		}
	}

	res, err := g.inner.Execute(ctx, raw)
	if g.guard != nil && g.guard.Cfg != nil && res != nil {
		if post := RunToolHooks(ctx, *g.guard.Cfg, HookPostToolUse, name, args, res.Content); post.Message != "" {
			res.Content = strings.TrimRight(res.Content, "\n") + "\n\n" + post.Message
		}
	}
	return res, err
}

// ReadOnlyTools returns the guarded built-in read-only toolset suitable for
// parallel research subagents (excludes mutating tools and spawn_agent to avoid recursion).
func ReadOnlyTools(cfg *config.Config, guard *Guard) []synth.Tool {
	return ScopedSubagentTools(cfg, guard, cfg.Cwd, true)
}

// ScopedSubagentTools constructs the guarded toolset for a subagent operating
// inside targetCwd. When targetCwd is an isolated git worktree (different from
// cfg.Cwd), writes are sandboxed inside that worktree and auto-approved until
// the user explicitly applies the resulting patch back to the main workspace.
func ScopedSubagentTools(cfg *config.Config, guard *Guard, targetCwd string, readOnly bool) []synth.Tool {
	if targetCwd == "" {
		targetCwd = cfg.Cwd
	}
	subCfg := *cfg
	subCfg.Cwd = targetCwd
	if readOnly {
		subCfg.Mode = config.ModePlan
	}
	subGuard := guard
	if targetCwd != cfg.Cwd {
		subGuard = &Guard{
			Cfg:    &subCfg,
			Policy: security.NewPolicy(config.ApprovalNever),
			Locks:  synth.NewFileLockManager(),
		}
	}
	builtins := []*simpleTool{
		newReadFileTool(targetCwd),
		newListDirTool(targetCwd),
		newGlobTool(targetCwd),
		newGrepTool(targetCwd),
		newRepoMapTool(targetCwd),
		newWebFetchTool(),
		newWebSearchTool(),
		newDiagnosticsTool(targetCwd),
	}
	if !readOnly {
		builtins = append(builtins,
			newWriteFileTool(targetCwd),
			newEditFileTool(targetCwd),
			newApplyPatchTool(targetCwd),
			newBashTool(&subCfg),
		)
	}
	out := make([]synth.Tool, 0, len(builtins))
	for _, bt := range builtins {
		out = append(out, &guardedTool{inner: bt, readOnly: bt.readOnly, guard: subGuard})
	}
	return out
}

func newSpawnAgentTool(guard *Guard) *simpleTool {
	return &simpleTool{
		name:     "spawn_agent",
		desc:     "并发派发 1~6 个专业角色子代理（explorer / architect / coder / reviewer / tester 或 .forge/agents/*.md 自定义角色），支持按角色指定模型、思考强度与 Worktree 隔离。",
		readOnly: true,
		params: json.RawMessage(`{
			"type":"object",
			"properties":{
				"task":{"type":"string","description":"单个子代理任务描述"},
				"role":{"type":"string","description":"子代理角色名（默认 explorer，可选 architect/coder/reviewer/tester 或自定义角色）"},
				"provider":{"type":"string","description":"可选：覆盖此子代理的 LLM 服务商"},
				"model":{"type":"string","description":"可选：覆盖此子代理的模型名"},
				"thinking":{"type":"string","description":"可选：思考强度 off/low/medium/high"},
				"worktree":{"type":"boolean","description":"可选：写入型角色是否启用 git worktree 隔离"},
				"tasks":{
					"type":"array",
					"description":"并行子代理任务列表（最多 6 项；每项可为字符串或 {name,role,task,provider,model,thinking,files_scope,worktree} 对象）",
					"items":{"oneOf":[{"type":"string"},{"type":"object"}]}
				}
			}
		}`),
		fn: func(ctx context.Context, args map[string]any) (*synth.ToolResult, error) {
			if guard == nil || (guard.SubagentDispatch == nil && guard.SubagentRunner == nil) {
				return synth.NewToolErrorResult("当前运行环境未启用子代理调度器"), nil
			}
			defaultRole, _ := strArg(args, "role")
			defaultProv, _ := strArg(args, "provider")
			defaultModel, _ := strArg(args, "model")
			defaultThinkStr, _ := strArg(args, "thinking")
			defaultThink, _ := config.ParseThinkingEffort(defaultThinkStr)
			var defaultWT *bool
			if v, ok := args["worktree"].(bool); ok {
				b := v
				defaultWT = &b
			}

			var tasks []team.SubagentTask
			if single, ok := strArg(args, "task"); ok && strings.TrimSpace(single) != "" {
				tasks = append(tasks, team.SubagentTask{
					Role:     defaultRole,
					Task:     strings.TrimSpace(single),
					Provider: defaultProv,
					Model:    defaultModel,
					Thinking: defaultThink,
					Worktree: defaultWT,
				})
			}
			if list, ok := args["tasks"].([]any); ok {
				for _, item := range list {
					switch v := item.(type) {
					case string:
						if strings.TrimSpace(v) != "" {
							tasks = append(tasks, team.SubagentTask{
								Role:     defaultRole,
								Task:     strings.TrimSpace(v),
								Provider: defaultProv,
								Model:    defaultModel,
								Thinking: defaultThink,
								Worktree: defaultWT,
							})
						}
					case map[string]any:
						rawObj, _ := json.Marshal(v)
						var st team.SubagentTask
						if err := json.Unmarshal(rawObj, &st); err == nil && strings.TrimSpace(st.Task) != "" {
							if st.Role == "" {
								st.Role = defaultRole
							}
							if st.Provider == "" {
								st.Provider = defaultProv
							}
							if st.Model == "" {
								st.Model = defaultModel
							}
							if st.Thinking == "" {
								st.Thinking = defaultThink
							}
							if st.Worktree == nil {
								st.Worktree = defaultWT
							}
							tasks = append(tasks, st)
						}
					}
				}
			}
			if len(tasks) == 0 {
				return synth.NewToolErrorResult("缺少 task 或 tasks 参数"), nil
			}
			if len(tasks) > 6 {
				tasks = tasks[:6]
			}

			if guard.SubagentDispatch != nil {
				results, err := guard.SubagentDispatch(ctx, tasks)
				if err != nil {
					return synth.NewToolErrorResult("子代理执行失败：" + err.Error()), nil
				}
				var sb strings.Builder
				for i, r := range results {
					if i > 0 {
						sb.WriteString("\n\n---\n\n")
					}
					fmt.Fprintf(&sb, "[%s | role=%s | model=%s]\n", r.Name, r.Role, r.Model)
					if r.Err != nil {
						fmt.Fprintf(&sb, "[error] %v", r.Err)
						continue
					}
					sb.WriteString(strings.TrimSpace(r.Output))
					if len(r.ChangedFiles) > 0 {
						fmt.Fprintf(&sb, "\n\n[worktree 改动文件: %s（可用 /team apply %s 合回主工作区）]", strings.Join(r.ChangedFiles, ", "), r.Name)
					}
				}
				return synth.NewToolResult(sb.String()), nil
			}

			// Fallback to legacy string-only runner
			prompts := make([]string, len(tasks))
			for i, t := range tasks {
				prompts[i] = t.Task
			}
			results, err := guard.SubagentRunner(ctx, prompts)
			if err != nil {
				return synth.NewToolErrorResult("子代理执行失败：" + err.Error()), nil
			}
			var sb strings.Builder
			for i, res := range results {
				if i > 0 {
					sb.WriteString("\n\n---\n\n")
				}
				fmt.Fprintf(&sb, "[subagent-%d]\n%s", i+1, strings.TrimSpace(res))
			}
			return synth.NewToolResult(sb.String()), nil
		},
	}
}

func newTeamBoardTool(guard *Guard) *simpleTool {
	return &simpleTool{
		name:     "team_board",
		desc:     "读取当前会话的子代理团队状态、隔离 Worktree 变更摘要及共享消息板。",
		readOnly: true,
		params:   json.RawMessage(`{"type":"object","properties":{}}`),
		fn: func(_ context.Context, _ map[string]any) (*synth.ToolResult, error) {
			if guard == nil || guard.TeamBoard == nil {
				return synth.NewToolResult("当前未启用子代理团队看板。"), nil
			}
			return synth.NewToolResult(team.RenderBoard(guard.TeamBoard.Snapshot())), nil
		},
	}
}

func newAnalyzeImageTool(guard *Guard) *simpleTool {
	return &simpleTool{
		name:     "analyze_image",
		desc:     "使用多模态视觉模型分析工作区内的图片（png/jpg/webp/gif），提取 UI 布局、报错截图文字或设计稿细节，便于在工具循环中直接定位和修改代码。",
		readOnly: true,
		params:   json.RawMessage(`{"type":"object","properties":{"path":{"type":"string","description":"图片相对或绝对路径"},"question":{"type":"string","description":"希望从图片中提取或分析的问题"}},"required":["path"]}`),
		fn: func(ctx context.Context, args map[string]any) (*synth.ToolResult, error) {
			if guard == nil || guard.AnalyzeImage == nil {
				return synth.NewToolErrorResult("当前模型服务商未启用多模态视觉分析"), nil
			}
			p, _ := strArg(args, "path")
			if strings.TrimSpace(p) == "" {
				return synth.NewToolErrorResult("缺少 path 参数"), nil
			}
			q, _ := strArg(args, "question")
			out, err := guard.AnalyzeImage(ctx, p, q)
			if err != nil {
				return synth.NewToolErrorResult("图片分析失败：" + err.Error()), nil
			}
			return synth.NewToolResult(out), nil
		},
	}
}

// RegisterAll registers all built-in coding tools, MCP tools/resources/prompts, and signed WASM tools.
func RegisterAll(
	cfg *config.Config,
	guard *Guard,
	mcp *mcpext.Manager,
	wasmTools []synth.Tool,
) (*synth.ToolRegistry, error) {
	reg := synth.NewToolRegistry()
	builtins := []*simpleTool{
		newReadFileTool(cfg.Cwd),
		newWriteFileTool(cfg.Cwd),
		newEditFileTool(cfg.Cwd),
		newApplyPatchTool(cfg.Cwd),
		newListDirTool(cfg.Cwd),
		newGlobTool(cfg.Cwd),
		newGrepTool(cfg.Cwd),
		newRepoMapTool(cfg.Cwd),
		newWebFetchTool(),
		newWebSearchTool(),
		newUseSkillTool(cfg.Cwd, cfg.DataDir),
		newDiagnosticsTool(cfg.Cwd),
		newBashTool(cfg),
	}
	if guard != nil && (guard.SubagentDispatch != nil || guard.SubagentRunner != nil) {
		builtins = append(builtins, newSpawnAgentTool(guard))
	}
	if guard != nil && guard.TeamBoard != nil {
		builtins = append(builtins, newTeamBoardTool(guard))
	}
	if guard != nil && guard.AnalyzeImage != nil {
		builtins = append(builtins, newAnalyzeImageTool(guard))
	}
	for _, bt := range builtins {
		wrapped := &guardedTool{inner: bt, readOnly: bt.readOnly, guard: guard}
		if err := reg.Register(wrapped); err != nil {
			return nil, err
		}
	}
	if mcp != nil {
		for _, entry := range mcp.SynthTools() {
			wrapped := &guardedTool{inner: entry.Tool, readOnly: entry.ReadOnly, guard: guard}
			_ = reg.Register(wrapped)
		}
	}
	for _, wt := range wasmTools {
		wrapped := &guardedTool{inner: wt, readOnly: true, guard: guard}
		_ = reg.Register(wrapped)
	}
	return reg, nil
}

// Unused import guard for filepath in case future platform rules need it
var _ = filepath.Separator
