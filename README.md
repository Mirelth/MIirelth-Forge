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
echo "找出所有 TODO" | forge -p        # -p 不带问题文本时从 stdin 读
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
| `web_fetch` | 抓 URL 转纯文本，拒绝内网与回环地址（重定向逐跳校验 + DNS 解析校验） | 否 |
| `web_search` | 搜索互联网返回标题/链接/摘要；默认免密钥（DDG，不通自动降级必应网页），可选 Brave/Bing API | 否 |
| `diagnostics` | 用 LSP 检查单文件编译/类型错误（ts/js/py），改完代码快速验证 | 否 |
| `use_skill` | 加载技能完整指令与附带资源（模型按任务自主调用） | 否 |
| `spawn_agent` | 派发独立上下文的子 agent | 否（子 agent 的写操作照常询问） |
| `write_file` | 创建/覆盖文件 | 是 |
| `edit_file` | 替换一段文本；缩进有差异时自动模糊匹配 | 是 |
| `apply_patch` | 按 unified diff 改多处/多文件 | 是 |
| `bash` | 在工作目录执行命令，默认 120s 超时；平台支持时在 OS 级沙箱中运行（默认断网，`network=true` 放行） | 是 |

- 所有文件工具都限制在工作目录内，`../` 与绝对路径逃逸会被拒绝；指向工作目录外的符号链接/junction 同样被拒绝（realpath 校验，读写都拦）。
- `edit_file` 在 `old_str` 命中多处时会列出每一处的行号与上下文；跨多处或多文件请用 `apply_patch`，它的任一 hunk 落不了位就整体不写入。
- `write_file` 缺 `content`、`edit_file` 缺 `new_str` 会直接报错且不落盘——避免模型漏参数把文件清空。要建空文件传 `content: ""`，要删除一段传 `new_str: ""`。
- 模型输出被长度上限截断时会给一条提示，并让模型在下一轮知道自己上一段没写完。
- 同一个失败调用（相同工具 + 相同参数，且期间没有任何成功的写操作）第 2 次出现时会被跳过，提示里带上一次的错误与替代方向；改过文件之后的重试不受影响。

## OS 级命令沙箱

`bash` 命令在机制可用的平台上被包进内核强制的边界（对齐 Codex CLI 的沙箱思路）：

| 平台 | 机制 | 边界 |
| --- | --- | --- |
| macOS | `sandbox-exec`（Seatbelt） | 默认拒绝；可写=工作目录+临时目录；网络默认禁止 |
| Linux | `bubblewrap`（bwrap） | 系统目录只读挂载；可写=工作目录+私有 /tmp；`--unshare-net` 断网 |
| Windows | 无等价轻量机制 | **不假装能沙箱**：明确提示降级，安全依赖审批与快照 |

- 配置 `"sandbox": false` 可关闭；`"sandboxNetwork": true` 全局放行网络。
- 单条命令确需联网（装依赖、git push）时模型会传 `network=true`。
- 机制缺失时自动降级为无沙箱并在输出注明，绝不静默假装已隔离。
- 自检会在沙箱里尝试越界写文件，必须被内核拒绝才算通过（仅 macOS/Linux 实测）。

## Skills

对齐 Claude Code 的 Agent Skills：技能是**模型自主决定何时使用**的能力包，区别于用户手动触发的 `/` 命令。

存放位置（项目级同名覆盖全局）：

| 形式 | 位置 |
| --- | --- |
| 目录（可附带脚本/资源） | `~/.forge/skills/<名称>/SKILL.md` 或 `<项目>/.forge/skills/<名称>/SKILL.md` |
| 单文件（无资源） | `~/.forge/skills/<名称>.md` 或 `<项目>/.forge/skills/<名称>.md` |

```markdown
<!-- .forge/skills/code-review/SKILL.md -->
---
name: code-review
description: 按团队规范做代码审查，输出按严重程度排序的问题清单
---
审查步骤：
1. 先读附带资源 template.md 了解输出格式（use_skill resource="template.md"）
2. ……
```

- **渐进披露**：系统提示只注入名称+描述清单；任务匹配时模型调用 `use_skill` 加载完整正文，不浪费上下文。
- 附带资源用 `use_skill name="..." resource="相对路径"` 读取，路径限制在技能目录内（越界拒绝），二进制与超大文件拒绝。
- frontmatter 可选；没有 description 时取正文首行。技能名只允许小写字母/数字/`-`/`_`。

## Hooks

在工具执行前后跑你自己的脚本（对齐 Claude Code / Codex 的钩子机制）。配置放 `~/.forge/hooks.json`（全局）或 `<项目>/.forge/hooks.json`（项目级覆盖）：

```json
{
  "PreToolUse":  [{ "matcher": "bash", "command": "node guard.js" }],
  "PostToolUse": [{ "matcher": "write_file|edit_file", "command": "node lint.js" }]
}
```

- 钩子进程从 stdin 收到 `{ event, tool, args, cwd, result? }` JSON。
- `PreToolUse` 退出码非 0 → **拦截**该调用，输出作为原因反馈给模型（不建快照、不执行）。
- `PostToolUse` 只通知不拦截，stdout 作为附注给模型（例如自动 lint 反馈）。
- `matcher` 是工具名正则，缺省匹配全部；每个钩子默认 10s 超时，超时会终止整棵进程树。
- **项目级配置需要显式信任**：`.forge/hooks.json` 来自仓库本身，首次使用时 TUI 会列出全部钩子命令请用户确认（或 `/hooks-trust`）；内容变更后信任自动失效。未信任的项目级钩子不执行，只附注说明。全局 `~/.forge/hooks.json` 是用户自己写的，不需要信任流程。

## LSP 诊断

`diagnostics` 工具按需拉起语言服务器，把编译/类型错误喂回模型（对齐 OpenCode）：

- `.ts/.tsx/.js/.jsx` → `typescript-language-server`；`.py` → `pyright-langserver`。
- 优先用项目 `node_modules/.bin` 里的服务器，其次全局 PATH；缺失时给出安装命令，不假装诊断过。
- 零依赖实现 JSON-RPC 客户端；Windows 上处理了 tsserver 的 URI 盘符大小写与进程树清理。

## 网页搜索

`web_search` 免密钥可用：DuckDuckGo HTML 端点优先，网络不通（部分区域被墙）自动降级必应网页解析。设置 `BRAVE_API_KEY` 或 `BING_API_KEY` 可换 JSON API 后端。所有请求复用内网黑名单 + DNS 校验 + 重定向逐跳校验。

## 授权

三种模式：`--approval writes`（默认，仅写操作询问）、`all`（全部询问）、`never`（全自动，`-y` 等价）。

按 `a`（本会话始终允许）只记住**当前这一条规则**，不会放开整个会话：

| 工具 | 规则示例 |
| --- | --- |
| `bash` | `bash:git status*`、`bash:npm test*` |
| `write_file` / `edit_file` / `apply_patch` | `write:src/**` |
| MCP 工具 | `mcp:mcp__fs__read_file` |

授权框会显示按 `a` 会记住什么。`/allow` 查看或手动新增规则，`/deny` 撤销。规则只活在会话内。

两类调用**不参与模式化记忆**，永远逐条询问：含 shell 操作符的复合命令，以及归一化后越出工作目录的路径（`src/../other/f` 会先按 `..` 归一化再比对，不会匹配 `write:src/**`；盘符/UNC 绝对路径同样不记忆）。

命令判定由授权与快照**共用**的分析器完成，按平台 shell 语义：POSIX 双引号内的 `$()`、反引号、`$VAR` 仍会执行/展开，一律按复合处理（单引号内才是字面）；Windows cmd 的单引号不保护操作符，`^` 转义与 `%VAR%` 展开保守按复合处理。规则推导与匹配同时按两种语义判定，跨平台不会互相放行。git/npm/docker 等「子命令决定危险性」的工具带选项时退化为**精确命令**记忆（`git -C . status` 只放行一模一样的命令，不会连带放行 `git push`）；根级文件的写授权也是精确记忆，不扩大为全树。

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

- `/checkpoints` 列出本会话的快照，`/undo <编号>` 回到任意一个。每次写入前各建一个快照，不做秒级合并，`/undo` 一次只回滚一次写入。
- 非 git 目录降级为文件拷贝（`<数据目录>/checkpoints/<会话>/<编号>/`），并记录完整文件清单：拷贝到 5000 个即停，但清单继续完整枚举；恢复时只删除「快照时刻不存在」的新增文件，因体积（>2MB）或数量被跳过拷贝的既有文件绝不误删；清单不完整时不删除任何文件。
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

`/help`、`/commands`、`/new`、`/clear`、`/sessions`、`/resume [id]`、`/compact`、`/cost`、`/allow [规则]`、`/deny <规则>`、`/undo [编号]`、`/checkpoints`、`/mcp`、`/hooks-trust`、`/model [名称]`、`/provider <名称>`、`/config`、`/init`、`/diff`、`/export [文件]`、`/reload`、`/!<命令>`、`/quit`。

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
npm run check        # 离线自检（源码），213 项起（按平台浮动），不需要网络或密钥
npm run typecheck    # tsc --noEmit
npm run build        # 编译到 dist/
npm run check:dist   # 对编译产物跑同一套自检
```

自检项数按平台略有浮动（Windows 213 项；macOS / 装有 bwrap 的 Linux 会多出符号链接与 OS 沙箱实测项）。git 快照与网络模拟等高风险段各自隔离异常，单段失败不会静默跳过其余检查。

自检覆盖：CJK 宽度与折行、路径沙箱（越界与符号链接逃逸）、编辑策略（模糊匹配 / 多重匹配 / `apply_patch` 多 hunk 与失败不落盘）、快照与恢复（git 与非 git 两条路径）、三家协议的 SSE 拼装与 `cache_control`、退避重试、模式化授权、并行合批与写锁、子 agent 隔离与并发上限、MCP 握手/调用/崩溃重启、`web_fetch` 的内网阻断（含非常规 IP 写法、IPv6 映射地址、重定向逐跳校验、DNS 解析校验）与 HTML 转文本、token 预算与步数上限、Markdown/高亮/增量重绘、OS 沙箱（可用平台实测越界写入被拒，不可用平台诚实降级）、hooks 拦截与附注、`web_search` 的 DDG/Bing 结果解析、LSP 诊断的降级与沙箱约束、skills 加载/覆盖/渐进披露/资源读取与越界防护。快照与自检的 git 调用固定 `core.autocrlf=false` 等配置，不受用户全局 git 配置影响。

CI 在 Ubuntu / macOS / Windows × Node 20 / 22 / 24 上跑 `typecheck + build + check:dist`。

## 已知限制

- OS 沙箱仅 macOS（Seatbelt）/ Linux（bubblewrap）可用；Windows 无等价轻量内核机制，明确降级为审批+快照，不假装隔离。沙箱内默认断网，需要联网的命令要显式 `network=true`。
- `web_search` 免密钥路径依赖 DDG/必应网页解析，页面结构变化可能导致解析失效；稳定使用建议配 Brave/Bing API 密钥。
- LSP 诊断需要本机装有对应语言服务器；只覆盖单文件及其可见依赖，不等于全项目检查。
- 子 agent 深度固定 1，不能嵌套。
- MCP 只实现 tools，没有 resources / prompts / sampling。
- 授权规则只在会话内有效，不落盘。
- `web_fetch` 会在请求前解析域名的全部 A/AAAA 记录并拒绝内网结果，但解析与实际连接之间仍有理论上的 TOCTOU 窗口（DNS rebinding 极速切换），彻底防住需要自定义连接器锁定已校验 IP。
- 语法高亮不是完整词法分析，多行字符串里的插值会当普通文本。
- `bash` 的非只读命令一律先建快照；在超大仓库上连续执行会明显变慢。只读白名单只覆盖明确无副作用的形式：带重定向/管道/命令替换、`find -delete`、`git config/remote`、`git branch -D` 等可写形式一律建快照。
- `edit_file` / `apply_patch` 兼容纯 CRLF 文件：LF 形式的匹配串会先归一化再匹配，写回保持 CRLF。混合换行文件（既有 CRLF 又有裸 LF）不做全局转换，只动命中行。`apply_patch` 落盘中途 IO 失败会回滚已写入的文件。
- 并发授权请求会排队逐个弹出，不会互相覆盖；Esc/Ctrl+C 一次拒绝全部排队请求并中止生成。
- 同一轮连续的 `spawn_agent` 并行派发（并发上限 3），与读写调用互为屏障；子代理被取消报取消而非失败。
- Windows 支持以 CI 矩阵（ubuntu / macos / windows × Node 20 / 22 / 24）跑通自检为准，没有做人工 TUI 手感验证。传统 conhost（非 Windows Terminal）下自动关闭鼠标捕获，滚轮不可用，用 PageUp/PageDown 滚动。

## 许可证

[MIT](LICENSE)
