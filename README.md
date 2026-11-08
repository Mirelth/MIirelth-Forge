# Forge

终端里的 AI 编程助手：全屏 TUI + 多协议大模型流式输出 + 工具调用 + MCP + 子 agent + git 快照回滚。

- **零运行时依赖**，源码是 TypeScript，开发时 `node src/main.ts` 直接跑（Node 24 原生类型擦除），发布版走 `dist/`，Node ≥ 20 即可。
- **多协议**：OpenAI 兼容、Anthropic Messages（带 prompt caching）、Gemini，任意 OpenAI 兼容端点也能接。
- **能回滚**：写文件前自动在 `refs/forge/checkpoints/*` 建快照，`/undo` 一键还原，不污染 `git log`。
- **能接入**：MCP 工具、子 agent、`web_fetch`、`repo_map`，也可以写一个 `.md` 文件给自己加斜杠命令。

## 安装

```bash
npm i -g mlirelth-forge
forge --version
```

或者从源码跑（不需要编译）：

```bash
git clone <repo> && cd Mlirelth-Forge
node --version            # 需要 >= 23.6，推荐 24
npm run dev               # 内置 mock 模型，离线演示完整链路
```

## 快速开始

```bash
# 1. 离线体验：内置 mock 模型，不联网、不需要密钥
forge --provider mock

# 2. 接真实模型
export FORGE_API_KEY=sk-...
forge

# 3. 换服务商
forge --provider anthropic                  # 需要 ANTHROPIC_API_KEY
forge --provider gemini                     # 需要 GEMINI_API_KEY
forge --provider deepseek                   # 需要 DEEPSEEK_API_KEY
forge --provider ollama --model qwen2.5-coder:7b
forge --base-url http://localhost:8000/v1 --model my-model

# 4. 单次执行，结果进管道
forge run "解释一下这个仓库的结构" | less
echo "找出所有 TODO" | forge -p
```

第一次运行会在 `~/.forge/` 下创建 `config.json` 与 `sessions/`。密钥**只从环境变量读取**，不写入配置文件。

## 服务商与协议

| provider | 协议 | 默认模型 | 密钥环境变量 |
| --- | --- | --- | --- |
| `openai` | OpenAI 兼容 | `gpt-4o-mini` | `OPENAI_API_KEY` |
| `anthropic` | Anthropic Messages | `claude-sonnet-4-5` | `ANTHROPIC_API_KEY` |
| `gemini` | Gemini generateContent | `gemini-2.5-pro` | `GEMINI_API_KEY` |
| `deepseek` | OpenAI 兼容 | `deepseek-chat` | `DEEPSEEK_API_KEY` |
| `moonshot` | OpenAI 兼容 | `kimi-k2-0711-preview` | `MOONSHOT_API_KEY` |
| `ollama` | OpenAI 兼容 | `qwen2.5-coder:7b` | — |
| `mock` | 内置离线 | `mock-1` | — |

Anthropic 协议会自动在 system 块与最后一条工具结果上打 `cache_control: ephemeral`，长会话能命中提示缓存。

## 配置

优先级：命令行参数 > 环境变量 > `~/.forge/config.json` > 内置默认值。

| 环境变量 | 说明 |
| --- | --- |
| `FORGE_API_KEY` / `OPENAI_API_KEY` | API 密钥；`anthropic` / `gemini` / `deepseek` / `moonshot` 也认各自的环境变量 |
| `FORGE_BASE_URL` / `OPENAI_BASE_URL` | 接口地址 |
| `FORGE_MODEL` | 模型名 |
| `FORGE_PROVIDER` | 服务商 |
| `FORGE_HOME` | 数据目录，默认 `~/.forge` |

```bash
forge --init-config     # 生成配置模板
```

```json
{
  "provider": "openai",
  "baseURL": "https://api.openai.com/v1",
  "model": "gpt-4o-mini",
  "approval": "writes",
  "maxSteps": 32,
  "systemPrompt": ""
}
```

项目根目录放 `AGENTS.md`（也支持 `FORGE.md` / `CLAUDE.md` / `.forge/AGENTS.md`），会自动注入系统提示。

## 工具

| 工具 | 说明 | 需要授权 |
| --- | --- | --- |
| `read_file` | 带行号读取，支持 offset/limit | 否 |
| `list_dir` | 列目录 | 否 |
| `glob` | `src/**/*.ts` 这类模式查找 | 否 |
| `grep` | 正则搜索文件内容 | 否 |
| `repo_map` | 按顶层目录列出仓库结构与顶层声明 | 否 |
| `web_fetch` | 抓 URL 转纯文本，拒绝内网与回环地址 | 否 |
| `spawn_agent` | 派发独立上下文的子 agent | 否（子 agent 的写操作照常询问） |
| `write_file` | 创建/覆盖文件 | 是 |
| `edit_file` | 替换一段文本；缩进有差异时自动模糊匹配 | 是 |
| `apply_patch` | 按 unified diff 改多处/多文件 | 是 |
| `bash` | 在工作目录执行命令，默认 120s 超时 | 是 |

- 所有文件工具都限制在工作目录内，`../` 与绝对路径逃逸会被拒绝。
- `edit_file` 在 `old_str` 命中多处时会列出每一处的行号与上下文；跨多处或多文件请用 `apply_patch`，它的任一 hunk 落不了位就整体不写入。
- `write_file` 缺 `content`、`edit_file` 缺 `new_str` 会直接报错且不落盘——避免模型漏参数把文件清空。要建空文件传 `content: ""`，要删除一段传 `new_str: ""`。
- 模型输出被长度上限截断时会给一条提示，并让模型在下一轮知道自己上一段没写完。
- 同一个失败调用（相同工具 + 相同参数，且期间没有任何成功的写操作）第 2 次出现时会被跳过，提示里带上一次的错误与替代方向；改过文件之后的重试不受影响。

## 授权

三种模式：`--approval writes`（默认，仅写操作询问）、`all`（全部询问）、`never`（全自动，`-y` 等价）。

按 `a`（本会话始终允许）只记住**当前这一条规则**，不会放开整个会话：

| 工具 | 规则示例 |
| --- | --- |
| `bash` | `bash:git status*`、`bash:npm test*` |
| `write_file` / `edit_file` / `apply_patch` | `write:src/**` |
| MCP 工具 | `mcp:mcp__fs__read_file` |

授权框会显示按 `a` 会记住什么。`/allow` 查看或手动新增规则，`/deny` 撤销。规则只活在会话内。

## 撤销与快照

写文件、改文件、执行非只读命令之前，Forge 会在 `refs/forge/checkpoints/<N>` 建一个快照。它只碰 `.git` 内部：

```bash
$ forge "重构一下 utils"
  ✓ 已建快照 #12

$ forge /undo
  已回到快照 #12（恢复 6 个文件，删除 1 个快照后新增的文件）。

$ git log --oneline
  37bfd8a Initial commit      ← 你的历史干净
```

- `/checkpoints` 列出本会话的快照，`/undo <编号>` 回到任意一个。
- 非 git 目录降级为文件拷贝（`<数据目录>/checkpoints/<会话>/<编号>/`）。
- `node_modules`、`dist`、`build` 这类目录永远不会被删除。

## MCP

配置放在 `~/.forge/mcp.json`（全局）或 `<项目>/.forge/mcp.json`（项目级，同名覆盖全局）：

```json
{
  "servers": {
    "filesystem": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "."]
    },
    "remote": {
      "url": "https://example.com/mcp",
      "headers": { "authorization": "Bearer <token>" }
    }
  }
}
```

- 支持 stdio（换行分隔 JSON-RPC）与 HTTP/SSE 两种传输。
- 外部工具注册成 `mcp__<服务器>__<工具>`，默认**需要授权**；配置里写 `"trust": "read"` 才当作只读。
- 服务器崩溃会按 1s/2s/4s 退避重启，60 秒内最多 3 次；`/mcp` 查看连接状态。

## 子 agent

模型可以调用 `spawn_agent` 把一段独立任务派出去：

```
  ◆ forge
    我分两路并行处理。

  ▸ 子 agent #1 · 读 8 文件 · 12s   [Tab 展开]
  ▸ 子 agent #2 · 读 6 文件 · 9s    [Tab 展开]

    合并后改了 4 个文件，快照 #13。
```

- 子 agent 有独立上下文，可读写、可跑命令，最后只把结论交回来。
- 深度固定 1（子 agent 不能再派子 agent），并发上限 3，超出的排队。
- 两个子 agent 改同一个文件时，写入按路径串行化，不会写出半截文件。
- 需要授权时冒泡到主会话，提示框标明是哪个子 agent 在要权限。

## 界面与快捷键

| 按键 | 作用 |
| --- | --- |
| `Enter` | 发送 |
| `Ctrl+J` | 输入换行 |
| `/` | 打开命令面板（随输入实时过滤） |
| `Tab` | 补全选中的 `/` 命令；没有菜单时展开/收起子 agent |
| `↑` / `↓` | 输入历史；命令面板打开时切换选中项 |
| `PageUp` / `PageDown` / 滚轮 | 滚动消息 |
| `Ctrl+A` / `Ctrl+E` | 行首 / 行尾 |
| `Ctrl+U` / `Ctrl+W` / `Ctrl+K` | 清空 / 删词 / 删到行尾 |
| `Esc` | 取消当前生成（或拒绝授权）；正在跑的 `bash` 会被连进程树一起终止 |
| `Ctrl+C` | 中断；连按两次退出 |
| `Ctrl+D` | 空输入时退出 |

开启鼠标捕获后，选中文本需要按住 `Shift`（终端惯例）。

## 命令

`/help`、`/commands`、`/new`、`/clear`、`/sessions`、`/resume [id]`、`/compact`、`/cost`、`/allow [规则]`、`/deny <规则>`、`/undo [编号]`、`/checkpoints`、`/mcp`、`/model [名称]`、`/provider <名称>`、`/config`、`/init`、`/diff`、`/export [文件]`、`/reload`、`/!<命令>`、`/quit`。

### 自定义 `/` 命令

放一个 `.md` 文件就能增加自己的斜杠命令：

| 位置 | 作用范围 |
| --- | --- |
| `<项目>/.forge/commands/<名称>.md` | 仅当前项目（同名覆盖全局） |
| `~/.forge/commands/<名称>.md` | 所有项目 |

```markdown
<!-- .forge/commands/review.md -->
> 代码审查
请审查 $ARGUMENTS，重点看错误处理、边界条件和并发问题。
先读相关文件，再给出按严重程度排序的具体建议。
```

文件名即命令名；首行 `> 描述` 可选；正文是发给模型的提示词，`$ARGUMENTS` 替换为参数。新增后用 `/reload` 重新加载。

## 上下文管理

- 每次请求前按模型估算 token 占用（CJK 按 1 token/字，其余 4 字符/token）。
- 占用 ≥ 80% 自动压缩一次（保留最近消息，把更早的对话压成摘要）；压缩后仍 ≥ 95% 直接给出可读错误，而不是等服务端 400。
- `maxSteps`（默认 32）到上限时提示「已达到单轮工具调用上限」，不会静默停止。
- 需要时让模型调用 `repo_map` 建立仓库整体认识，它不自动注入，避免大会话开场的扫描开销。

## 项目结构

```
src/
  main.ts            CLI 入口（解析 → 分发）
  cli/               参数解析、离线自检、非交互执行
  config/            preset / 环境变量 / 配置文件 / MCP 配置
  llm/               协议分发、OpenAI / Anthropic / Gemini / mock、SSE、退避重试
  tools/             fs / search / shell / patch / web / 按路径写锁
  tools/mcp/         JSON-RPC 客户端、服务器注册与守护
  agent/             工具循环、子 agent、上下文压缩、token 估算、快照、授权策略
  session/           会话原子读写
  tui/               屏幕帧缓冲、Markdown、语法高亮、命令面板
  util/              显示宽度与折行、路径沙箱
```

## 开发与验证

```bash
npm run check        # 离线自检（源码），89 项，不需要网络或密钥
npm run typecheck    # tsc --noEmit
npm run build        # 编译到 dist/
npm run check:dist   # 对编译产物跑同一套自检
```

自检覆盖：CJK 宽度与折行、路径沙箱、编辑策略（模糊匹配 / 多重匹配 / `apply_patch` 多 hunk 与失败不落盘）、快照与恢复（git 与非 git 两条路径）、三家协议的 SSE 拼装与 `cache_control`、退避重试、模式化授权、并行合批与写锁、子 agent 隔离与并发上限、MCP 握手/调用/崩溃重启、`web_fetch` 的内网阻断与 HTML 转文本、token 预算与步数上限、Markdown/高亮/增量重绘。

CI 在 Ubuntu / macOS / Windows × Node 20 / 22 / 24 上跑 `typecheck + build + check:dist`。

## 已知限制

- 没有 `web_search`（需要第三方搜索 API 密钥）。
- 子 agent 深度固定 1，不能嵌套。
- MCP 只实现 tools，没有 resources / prompts / sampling。
- 授权规则只在会话内有效，不落盘。
- `web_fetch` 的主机名黑名单不解析 DNS，恶意域名解析到内网 IP 的情况拦不住。
- 语法高亮不是完整词法分析，多行字符串里的插值会当普通文本。
- `bash` 的非只读命令一律先建快照；在超大仓库上连续执行会明显变慢（只读命令有白名单跳过）。
- Windows 支持以 CI 矩阵（ubuntu / macos / windows × Node 20 / 22 / 24）跑通自检为准，没有做人工 TUI 手感验证。

## 许可证

[MIT](LICENSE)
