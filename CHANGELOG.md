# Changelog

本项目的所有重要改动都记录在这里。格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循[语义化版本](https://semver.org/lang/zh-CN/)。

## [未发布]

### 修复

- **`web_fetch` 重定向绕过内网黑名单**：此前 `redirect: 'follow'` 只校验初始 URL，公网地址 302 到 `localhost`/内网 IP 会被直接跟随。现改为手动逐跳处理：每一跳重新校验协议与主机，拒绝跳入内网或非 http/https 协议；最多 5 跳，总时长仍受 10s 预算约束。
- **`web_fetch` IPv6 映射地址绕过**：`http://[::ffff:127.0.0.1]/` 这类映射/翻译地址实际连的是 IPv4，此前不在黑名单内。现展开成 IPv4 后再判（含 `::ffff:7f00:1` 十六进制与 `::ffff:0:127.0.0.1` 变体）。
- **`isBlockedHost` 补齐非常规 IPv4 写法**：纯整数（`2130706433`）、十六进制（`0x7f000001`）、八进制（`0177.0.0.1`）、简写（`127.1`）按 inet_aton 语义归一化后判断。`webFetchTool` 因 `new URL()` 先行归一化本不受影响，此修复让函数自身语义完备（纵深防御）。
- **路径沙箱符号链接逃逸**：`resolveWithin` 此前只做字符串检查，工作目录内指向外部的符号链接/junction 可读写沙箱外文件。现增加 realpath 校验：已存在路径取真实路径比对；新建文件向上找最近已存在祖先再拼回剩余部分；cwd 本身为符号链接时两边都取真实路径。指向工作目录内部的链接不受影响。

- **`web_fetch` DNS 层内网绕过**：公网域名解析到内网 IP（恶意解析 / DNS rebinding）此前拦不住。现请求前解析全部 A/AAAA 记录，任一地址命中黑名单即拒绝；初始 URL 与每一跳重定向目标都做此校验，解析受剩余超时预算约束。
- **快照受用户全局 git 配置影响**：Windows 上 `core.autocrlf=true` 会让快照恢复出的文件被转成 CRLF，与快照内容不一致，自检也因此失败。快照与自检的 git 调用现固定 `core.autocrlf=false`、`core.safecrlf=false`、`core.filemode=false`，保证字节级忠实、行为跨机器一致。

### 新增（对标竞品补齐能力差距）

- **OS 级命令沙箱**（对标 Codex CLI）：macOS 用 sandbox-exec（Seatbelt 默认拒绝策略），Linux 用 bubblewrap（系统只读挂载 + 私有 /tmp + 可选断网）。可写边界=工作目录+临时目录，网络默认禁止，单条命令可传 `network=true` 放行。Windows 无等价轻量机制，明确降级并提示，不假装隔离。配置 `sandbox` / `sandboxNetwork` 可控。
- **Hooks**（对标 Claude Code / Codex）：`PreToolUse` / `PostToolUse` 钩子，全局 `~/.forge/hooks.json` + 项目级 `.forge/hooks.json`。钩子从 stdin 收 JSON；Pre 非零退出拦截调用（不建快照不执行），Post 输出作为附注反馈模型。matcher 正则匹配工具名，默认 10s 超时。
- **LSP 诊断工具 `diagnostics`**（对标 OpenCode）：零依赖 JSON-RPC 客户端，按需拉起 typescript-language-server / pyright，把编译/类型错误喂回模型。优先项目本地 node_modules/.bin；修复了 Windows 上 tsserver 的 URI 盘符大小写/%3A 编码匹配与进程树清理。已用真实语言服务器实测报出类型错误。
- **网页搜索工具 `web_search`**：免密钥可用——DuckDuckGo HTML 优先，不可达自动降级必应网页解析；可选 BRAVE_API_KEY / BING_API_KEY 换 JSON API。复用内网黑名单 + DNS 校验 + 重定向逐跳校验。已实测返回真实搜索结果。
- **Agent Skills**（对标 Claude Code）：`.forge/skills/<名称>/SKILL.md`（目录形式可附带脚本/资源）或 `<名称>.md`（单文件），全局+项目级、项目级同名覆盖。frontmatter 提供 name/description；名称+描述清单注入系统提示（渐进披露），模型任务匹配时调用新工具 `use_skill` 加载完整正文，`resource` 参数读取附带资源（限制在技能目录内，拒绝越界/二进制/超大文件）。与手动触发的 `/` 命令互补。

### 变更

- 离线自检从 114 项扩到 156 项：新增符号链接读写拦截与正常路径回归、非常规内网写法、IPv6 映射直连、重定向逐跳校验（内网/非 http 协议/循环上限/正常响应）、DNS 解析校验（内网/混合记录/IPv6/公网放行/解析失败可读）、自定义本地端点免密钥提示、OS 沙箱（可用平台实测越界写入被拒/不可用平台诚实降级/关闭时行为不变）、hooks（加载/拦截/matcher/附注/无配置零开销）、web_search 的 DDG 与 Bing 解析及实体解码、diagnostics 降级与沙箱约束、skills 加载/覆盖/渐进披露/资源读取与越界防护。重定向与 DNS 测试用临时替换全局 fetch / dns.lookup 的离线方案，不依赖外网。
- 系统提示词加入新工具使用指引（先 diagnostics 验证、先 search 后 fetch、沙箱断网与钩子拦截的行为说明）。
- README 同步自检项数、工具表与四个新能力小节。

### 已知限制（新增）

- `web_fetch` 的 DNS 校验与实际连接之间仍有理论上的 TOCTOU 窗口（DNS rebinding 极速切换）；彻底防住需要自定义连接器锁定已校验 IP，当前实现已拦掉常规恶意解析。
- 路径沙箱的 realpath 校验与实际读写之间存在理论上的 TOCTOU 窗口（校验后链接被并发替换），单用户 CLI 场景下风险极低。
- OS 沙箱仅 macOS/Linux 可用，Windows 明确降级；沙箱内默认断网，联网命令需显式放行。
- `web_search` 免密钥路径依赖网页解析，页面结构变化可能失效；稳定使用建议配 API 密钥。
- LSP 诊断需本机装有语言服务器，只覆盖单文件及其可见依赖。

## [0.2.0] - 2026-11-08

从「能演示的参考实现」推到「可以发布给别人用」。十项硬伤逐条补齐，离线自检从 21 项扩到 89 项。

### 新增

- **MCP 客户端**：stdio 与 HTTP/SSE 双传输，`initialize` / `tools/list` / `tools/call`，工具以 `mcp__<server>__<tool>` 注册；进程守护（stderr 环形缓冲、1s/2s/4s 退避重启、60 秒内最多 3 次）、退出时 SIGTERM → 5s → SIGKILL。配置在 `~/.forge/mcp.json` 与 `.forge/mcp.json`。
- **git 影子快照与 `/undo`**：写类工具执行前在 `refs/forge/checkpoints/N` 建快照，不进 `git log`、不动当前分支；恢复时能还原被删文件、清掉快照之后新增的文件。非 git 目录降级为文件拷贝。配套 `/checkpoints`。
- **Anthropic 与 Gemini 原生协议**：除 OpenAI 兼容外，支持 Messages API（带 `cache_control` 提示缓存）与 `generateContent`。`Config.protocol` 与 provider 品牌解耦。
- **`apply_patch` 工具**：unified diff 多 hunk、多文件改动，任一 hunk 落不了位就整体不写入。
- **worker 子 agent**：`spawn_agent` 派发独立上下文的可读写子 agent，深度固定 1、并发上限 3、授权冒泡到主会话并标明来源；TUI 折叠成一行，`Tab` 展开。
- **并行工具执行**：同一轮里连续的只读调用并发执行，写类调用是屏障。
- **`web_fetch`**：抓 http/https 转纯文本，阻断内网与回环地址。
- **`repo_map`**：按顶层目录列出仓库结构与顶层声明，按需调用。
- **上下文预算管理**：CJK 感知的 token 估算，按模型名匹配上下文上限，占用 ≥80% 自动压缩、≥95% 明确报错。
- **TUI 重写**：Markdown 渲染、6 种语言语法高亮、帧差量重绘（长会话不再闪）、括号粘贴、鼠标滚轮。
- **发布基建**：MIT LICENSE、GitHub Actions 三平台 × Node 20/22/24 矩阵、`dist/` 编译产物与 npm 包配置、CHANGELOG。

### 变更

- **授权粒度**：`a`（本会话始终允许）不再放行整个会话的所有工具，只记住当前这一条规则，例如 `bash:git status*`、`write:src/**`。授权框会显示按 `a` 会记住什么。新增 `/allow` 与 `/deny`。
- **编辑策略**：`edit_file` 精确匹配失败后按「忽略缩进与行内空白」模糊匹配；多重匹配时返回每一处的行号与上下文，而不是只报错。
- **429/5xx 重试**：指数退避 500ms → 1s → 2s（+抖动），最多 4 次，遵守 `Retry-After`；400/401/403/404/422 不重试。
- **分发形态**：`bin` 指向 `dist/main.js`，`engines.node >= 20`（不再要求 Node 23.6+）。源码仍是零依赖的 `.ts`，开发时 `node src/main.ts` 直接跑。
- `maxSteps` 默认从 24 提到 32，到达上限时给出继续提示而不是静默停止。
- 源码按域拆成 `cli/` `config/` `llm/` `tools/` `agent/` `session/` `tui/` `util/`。

### 修复

- `edit_file` 的 `new_str` 里出现 `$&`、`$1` 时会被当成替换模式，改写后内容出错。
- 并发保存会话时临时文件名固定为 `.tmp`，两个并行工具同时保存会互相截断。
- 工具参数解析失败、路径越界、shell 启动失败等错误现在都有明确的可读信息。
- **`write_file` 缺 `content` 会把目标文件清空、`edit_file` 缺 `new_str` 会删掉匹配段，两者都返回成功。** 现在只检查「键是否存在」，缺键时报错且不落盘；`content: ""` 建空文件、`new_str: ""` 删除一段仍然合法。
- **`bash` 取消后子进程继续跑到超时。** 现在取消会杀掉整个进程组（POSIX `kill(-pid)`、Windows `taskkill /T /F`），超时也走同一条路径；工具结果标记为「已取消」而不是「出错」。
- **模型输出被长度上限截断时被静默丢弃**（OpenAI `length` / Anthropic `max_tokens` / Gemini `MAX_TOKENS`）。现在会提示用户回答不完整，并在下一次请求里让模型知道自己上一段没写完。
- **参数非法的工具调用会先弹一个空命令的授权框**，用户批准后才发现调用本身是坏的。现在参数解析失败直接返回错误，不弹授权、不建快照。
- 提示词补上「并行执行」「授权可被拒绝」「写操作有快照可回滚」三件事——这三项能力此前已实现但模型不知道。
- **`read_file` / `edit_file` 缺 `path` 时报 `EISDIR: illegal operation on a directory`**，看不出是漏了参数。现在与 `write_file` 一致，直接报「缺少 path 参数」。
- **模型对同一个失败调用反复重试**（复现时 4 次 `read_file` 全部失败，5 次模型请求）。现在识别「相同工具 + 相同参数 + 期间没有任何成功的写操作」，第 2 次起跳过执行并给出上一次的错误与替代方向。判定带 generation：任何可能改动文件成功的调用（含子 agent 与 MCP 工具）都会解除拦截，所以「改完代码再跑同一条测试」不受影响。

### 已知限制

- 没有 `web_search`（需要第三方搜索 API 密钥，会增加安装门槛）。
- 子 agent 深度固定 1，不能嵌套。
- MCP 只实现了 tools，没有 resources / prompts / sampling。
- 授权规则只活在会话内，不落盘。
- `web_fetch` 的主机名黑名单不解析 DNS，恶意域名解析到内网 IP 的情况拦不住。

## [0.1.0] - 2026-11-07

首个版本：全屏 TUI、OpenAI 兼容流式客户端、7 个工具、路径沙箱、授权确认、会话持久化、上下文压缩、自定义 `/` 命令、21 项离线自检。
