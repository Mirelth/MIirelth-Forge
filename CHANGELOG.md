# Changelog

本项目的所有重要改动都记录在这里。格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循[语义化版本](https://semver.org/lang/zh-CN/)。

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
