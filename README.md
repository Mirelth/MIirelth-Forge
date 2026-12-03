# Forge — Powered by Mirelth-Synth v8.0

**基于 [Mirelth-Synth v8.0](https://github.com/Mirelth/Mirelth-Synth) 构建的零 CGO 单二进制终端 AI 编程助手**

Forge 将 **Mirelth-Synth v8.0** 的工业级 Agent 运行时、弹性多模型路由、SQLite 持久化记忆、Ed25519 签名 WASM 沙箱与 AG-UI/A2A 协议能力，落地为开箱即用的单个原生可执行文件。无需 Node/Python 运行时，不依赖 CGO，下载即用。

---

## 核心架构

```mermaid
flowchart TB
    UI["交互层：全屏终端 TUI / 行式 REPL (--no-tui) / 非交互 run (-p) / AG-UI SSE (--serve-agui)"]
    CAP["Forge 工程能力层：Plan/Build 模式门控 · 彩色 Diff 授权弹窗 · @文件/图片上下文 · 非线性会话树 (/fork /checkout) · Git 影子快照 (/undo)"]
    EXT["扩展与安全层：双语义命令沙箱 · Ed25519 签名 WASM 插件 · 信任门控 MCP · 常驻多语言 LSP (TS/Py/Go/Rust)"]
    SYNTH["Mirelth-Synth v8.0 运行时底座：10+ ResilientProvider · CapabilityAgent EventsSeq · FileLockManager · Pool 子代理池 · SQLite Memory · wazero"]

    UI --> CAP --> EXT --> SYNTH
```

---

## 为什么选择 Forge × Mirelth-Synth v8.0

| 维度 | Forge (Synth v8.0 底座) | Claude Code | OpenCode | Codex CLI | Pi |
| --- | --- | --- | --- | --- | --- |
| **交付形态** | **零 CGO 单个静态二进制** | Node/Native 安装 | Go/TS | Rust 二进制 | Node 包 |
| **模型底座与容灾** | **10+ Synth Provider + 熔断重试** | Anthropic 为主 | 多家兼容 | OpenAI 为主 | 多家兼容 |
| **扩展沙箱** | **OS 沙箱 + Ed25519 签名 WASM (`wazero`) + SHA-256 信任 MCP** | MCP / Hook | MCP / LSP | Seatbelt / Landlock | JS Extension |
| **会话与回滚** | **非线性分支树 (`/tree`/`/fork`/`/checkout`) + Git 影子快照与旁路 `.env` 同步回退** | 线性会话 + 检查点 | 会话历史 + Undo | 线性会话 | 树状会话 |
| **代码反馈** | **全屏 TUI Diff 弹窗 + 常驻热启动多语言 LSP 增量 `didChange` 诊断** | TUI + LSP | TUI + LSP | TUI | 极简 TUI |
| **远程与生态协议** | **原生一键输出 `--serve-agui` SSE 协议** | 封闭 CLI | Server 模式 | 封闭 CLI | RPC |

---

## 安装

### 1. 下载预编译单二进制（推荐）

从 [GitHub Releases](../../releases) 下载对应平台（`linux/amd64`、`linux/arm64`、`darwin/amd64`、`darwin/arm64`、`windows/amd64`、`windows/arm64`）压缩包，解压即可直接运行 `forge` / `forge.exe`，无需任何运行时依赖。

### 2. 从源码构建（需要 Go 1.26+）

```bash
git clone https://github.com/Mirelth/MIirelth-Forge.git && cd MIirelth-Forge
CGO_ENABLED=0 go build -trimpath -ldflags "-s -w" -o bin/forge ./cmd/forge
./bin/forge --version
```

> 亦可通过 `go install github.com/Mirelth/Mirelth-Forge/cmd/forge@latest` 安装（需 Go module 路径与仓库大小写对齐后生效）。

---

## 快速开始

```bash
# 1. 零密钥离线体验（内置 Synth DemoProvider，全链路本地可跑）
forge --provider demo

# 2. 运行零网络离线自检（验证路径沙箱、WASM 验签、Git 快照、Plan 门控、AG-UI 等 10 项核心能力）
forge --selftest

# 3. 接入真实大模型启动全屏 TUI
export FORGE_API_KEY=sk-...
forge

# 4. 切换 10+ Synth Provider（环境变量只从进程环境读取，不落盘 config.json）
forge --provider anthropic                   # ANTHROPIC_API_KEY
forge --provider gemini                      # GEMINI_API_KEY
forge --provider deepseek                    # DEEPSEEK_API_KEY
forge --provider qwen                        # DASHSCOPE_API_KEY
forge --provider glm                         # ZHIPU_API_KEY
forge --provider ollama --model qwen2.5-coder:7b
forge --base-url http://localhost:8000/v1 --model my-model

# 5. 带多模态图片或代码引用单次执行（适合脚本 / 管道）
forge --image screenshot.png run "结合截图和 @internal/runtime/engine.go 定位布局问题"
echo "扫描仓库中的潜在竞态" | forge -p

# 6. 启动标准 AG-UI SSE HTTP 服务（同时提供 /healthz 与 /agui）
forge --serve-agui :8090
```

首次运行会在 `~/.forge/`（可通过 `FORGE_HOME` 覆盖）创建 `config.json` 与 `memory.db`。API 密钥仅从环境变量读取，不会写入配置文件。

---

## 全屏终端 TUI 与快捷键

直接运行 `forge` 默认进入零 CGO 全屏备用屏幕 TUI（支持 Windows Terminal / macOS / Linux，也可通过 `--no-tui` 回退为轻量行式 REPL）：

| 快捷键 | 作用 |
| --- | --- |
| `Tab` | 触发或切换 `@文件/@目录/@图片` 模糊补全与 `/斜杠命令` 自动补全 |
| `↑` / `↓` | 在补全弹窗中选择候选；弹窗关闭时浏览历史输入 |
| `Enter` | 补全弹窗打开时确认选中项；否则提交消息或执行斜杠命令 |
| `Ctrl+P` / `Shift+Tab` | 在 Build（可读写）与 Plan（只读规划）模式间即时切换（弹窗打开时 `Shift+Tab` 向上切换候选） |
| `Ctrl+T` | 展开 / 折叠模型推理思考过程（Thinking） |
| `PgUp` / `PgDn` / 鼠标滚轮 | 上下滚动历史对话流；`End` 回到最新输出 |
| `Ctrl+L` | 清空屏幕视图（不销毁后台非线性会话树与快照） |
| `Ctrl+C` / `Esc` | 推理期间中止本轮生成；空闲时双击 `Ctrl+C` 或按 `Ctrl+D` 退出 |

遇到需要授权的写文件或危险 Bash 操作时，TUI 底部会弹出彩色 **Diff 预览授权框**：按 `y` 允许、按 `n`/`Esc` 拒绝、按 `a` 本会话记住精确/目录规则、按 `s` 持久化到项目 `.forge/permissions.json`。

---

## 交互斜杠命令

| 命令 | 说明 |
| --- | --- |
| `/plan` / `/build` | 切换到只读规划模式（拦截写工具与非只读 Bash）或可读写执行模式 |
| `/setup`（或 `Ctrl+G`） | 打开交互式环境引导向导（服务商 / API Key / 接口地址 / 上下文长度 / 思考强度） |
| `/thinking <级别>` | 查看或热切换思考强度（`off` / `low` / `medium` / `high`） |
| `/context <长度>` | 查看或设置上下文窗口预算（`32k` / `64k` / `128k` / `200k` / `1M`） |
| `/agents` | 查看内置（`explorer`/`architect`/`coder`/`reviewer`/`tester`）与 `.forge/agents/*.md` 自定义子代理角色 |
| `/team <目标>`（别名 `/swarm`） | 启动多角色子代理团队（规划 → 并发执行 + Worktree 隔离 → Reviewer 交叉审查 → 汇总交付），TUI 实时展示进度看板 |
| `/team board` / `/team apply <成员>` | 查看子代理共享任务板与消息板，或将隔离 Worktree 改动经快照保护后合回主工作区 |
| `/debate <议题>` | 调用 Synth v8.0 原生 `NewDebate` 启动正反双代理结构化架构辩论 |
| `/tree` | 打印当前会话的非线性分支拓扑树 |
| `/fork <分支> [节点id]` | 从当前 HEAD 或历史节点分叉探索替代技术方案 |
| `/checkout <分支\|节点id>` | 切换回任意活跃分支或历史节点继续对话 |
| `/undo [编号] [--keep-chat]` | 从 Git 影子快照 `refs/forge/checkpoints/*` 回滚代码（默认同步回退对话树，原对话保留在 `undo-<id>` 分支） |
| `/checkpoints` | 列出本会话所有已创建的代码与对话检查点 |
| `/diff` | 显示当前工作区未提交的彩色 Unified Diff |
| `/allow [规则] [--save]` | 查看或新增会话/项目级持久化权限规则 |
| `/deny <规则>` | 撤销会话内授权规则 |
| `/at <关键词>` | 模糊检索工作区路径（对话中直接输入 `@片段` 即可自动注入文件内容或图片） |
| `/image <路径>` | 挂载 `png/jpg/webp/gif` 图片到下一条多模态消息（自动路由至 Synth `MultimodalProvider`） |
| `/mcp` / `/mcp-trust` | 查看 MCP 工具/资源/提示词状态，或按 SHA-256 信任项目级 `.forge/mcp.json` |
| `/hooks` / `/hooks-trust` | 查看 `PreToolUse` / `PostToolUse` 钩子，或按 SHA-256 信任项目级 `.forge/hooks.json` |
| `/skills` | 查看 `~/.forge/skills` 与 `.forge/skills` 下已发现的 Agent Skills（按需 `use_skill` 加载） |
| `/lsp` | 查看常驻多语言 LSP 支持（TS/JS、Python、Go、Rust） |
| `/wasm` | 查看 `.forge/wasm/` 下已通过 Ed25519 验签的 `wazero` 插件工具 |
| `/model [名称]` / `/provider <名称>` | 运行时热切换模型与 Synth 服务商 |
| `/clear` / `/help` / `/quit` | 清屏、查看帮助或保存退出 |

---

## 安全与信任边界

- **工作区路径沙箱**：所有读写与符号链接解析（`EvalSymlinks`）均被严格限制在 `--cwd` 工作目录内，阻止目录穿越。
- **双语义 Shell 命令分析**：同时按 POSIX（双引号内 `$()`/反引号展开）与 Windows `cmd.exe`（`^`/`%VAR%` 与单引号不保护操作符）分析复合命令与高危参数（如 `env`、`fd --exec`、`rg --pre`、`git -C ... push`）。
- **项目配置 SHA-256 信任门控**：仓库自带的 `.forge/mcp.json` 与 `.forge/permissions.json` 默认隔离，必须人工通过 `/mcp-trust` 或显式授权按内容哈希校验后才允许生效，任何篡改立即失效。
- **OS 沙箱 + Ed25519 WASM 插件沙箱**：在支持平台上启用 `sandbox-exec`（macOS）与 `bubblewrap`（Linux）；第三方扩展运行在 Synth v8.0 提供的零 CGO `wazero` 沙箱中，加载前强制验证 Ed25519 公钥签名。

---

## 历史版本与开源许可

- 早期 Node.js / TypeScript 版（`v0.2.0`）已归档至 [`legacy-ts/`](legacy-ts/README.md)。
- Forge 主体采用 [MIT License](LICENSE)；底层运行时引擎 **Mirelth-Synth v8.0** 采用 Apache License 2.0，第三方归属与声明见 [NOTICE](NOTICE)。
