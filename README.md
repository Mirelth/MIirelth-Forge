# Forge

终端里的 AI 编程助手，形态参考 `pi` / `opencode`：全屏 TUI + 大模型流式输出 + 可调用本地文件/命令工具，带授权确认与会话持久化。

**零运行时依赖**，源码是 TypeScript，直接用 Node 24 的原生类型擦除运行，不需要编译、不需要 `npm install` 就能启动。

## 快速开始

```bash
# 需要 Node >= 23.6（推荐 24）
node --version

# 1. 离线体验（内置 mock 模型，不联网、不需要密钥）
npm run dev
# 或：node --no-warnings src/main.ts --provider mock

# 2. 接入真实模型（OpenAI 兼容协议）
export FORGE_API_KEY=sk-...
npm start

# 3. 其它服务商
forge --provider deepseek                # 需要 DEEPSEEK_API_KEY
forge --provider ollama --model qwen2.5-coder:7b
forge --base-url http://localhost:8000/v1 --model my-model

# 4. 单次执行，结果进管道
forge run "解释一下这个仓库的结构" | less
echo "找出所有 TODO" | forge -p
```

第一次运行会在 `~/.forge/` 下创建 `config.json` 与 `sessions/`。密钥**只从环境变量读取**，不写入配置文件。

## 配置

优先级：命令行参数 > 环境变量 > `~/.forge/config.json` > 内置默认值。

| 环境变量 | 说明 |
| --- | --- |
| `FORGE_API_KEY` / `OPENAI_API_KEY` | API 密钥；`deepseek`/`moonshot` 也可用各自的环境变量 |
| `FORGE_BASE_URL` / `OPENAI_BASE_URL` | OpenAI 兼容接口地址 |
| `FORGE_MODEL` | 模型名 |
| `FORGE_PROVIDER` | `openai` / `deepseek` / `moonshot` / `ollama` / `mock` |
| `FORGE_HOME` | 数据目录，默认 `~/.forge` |

内置 preset：`openai`、`deepseek`、`moonshot`、`ollama`、`mock`。任意 OpenAI 兼容端点都可以用 `--base-url` 接入。

```bash
forge --init-config     # 生成配置模板
cat ~/.forge/config.json
```

配置文件示例（注意：不要写 apiKey）：

```json
{
  "provider": "openai",
  "baseURL": "https://api.openai.com/v1",
  "model": "gpt-4o-mini",
  "approval": "writes",
  "maxSteps": 24,
  "systemPrompt": ""
}
```

项目根目录放 `AGENTS.md`（也支持 `FORGE.md` / `CLAUDE.md` / `.forge/AGENTS.md`），会自动注入系统提示。

## 界面与快捷键

```
┌ Forge │ gpt-4o-mini │ ~/project │ 会话 m1abc-12ef ──────────────┐
│ ❯ 你                                                            │
│   帮我看看 src/agent.ts 里的错误处理                             │
│ ◆ forge · gpt-4o-mini                                           │
│   我先读一下这个文件。                                           │
│   ✓ read_file src/agent.ts                                       │
│      1 | import ...                                              │
├─────────────────────────────────────────────────────────────────┤
│ ❯ 输入问题…▏                                                    │
│  就绪                          ↑1.2k ↓340 tokens │ /help        │
└─────────────────────────────────────────────────────────────────┘
```

| 按键 | 作用 |
| --- | --- |
| `Enter` | 发送 |
| `Ctrl+J` | 输入换行 |
| `/` | 打开命令面板（随输入实时过滤） |
| `Tab` | 补全当前选中的 `/` 命令 |
| `↑` / `↓` | 输入历史；命令面板打开时切换选中项 |
| `PageUp` / `PageDown` | 滚动消息 |
| `Ctrl+A` / `Ctrl+E` | 行首 / 行尾 |
| `Ctrl+U` / `Ctrl+W` / `Ctrl+K` | 清空 / 删词 / 删到行尾 |
| `Esc` | 取消当前生成（或拒绝授权） |
| `Ctrl+C` | 中断；连按两次退出 |
| `Ctrl+D` | 空输入时退出 |

## 命令面板

输入 `/` 立即弹出命令列表（随输入实时过滤），`↑`/`↓` 选择、`Tab` 补全、`Enter` 执行、`Esc` 关闭；`/commands` 列出全部命令及来源。

内置命令：`/help`、`/commands`、`/new`、`/clear`、`/sessions`、`/resume [id]`、`/compact`、`/cost`、`/model [名称]`、`/provider <名称>`、`/config`、`/init`（生成 `AGENTS.md`）、`/diff`（查看 git 改动）、`/export [文件]`（导出会话为 Markdown）、`/reload`、`/!<命令>`（直接跑 shell，不经过模型）、`/quit`。

## 自定义 / 命令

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

文件名即命令名；首行 `> 描述` 可选，会显示在命令面板里；正文是发给模型的提示词，`$ARGUMENTS` 替换为命令参数。执行 `/review src/agent.ts` 等价于把替换后的文本作为提问发送。新增或修改后用 `/reload` 重新加载。

## 工具与安全

| 工具 | 说明 | 需要授权 |
| --- | --- | --- |
| `read_file` | 带行号读取，支持 offset/limit | 否 |
| `list_dir` | 列目录 | 否 |
| `glob` | `src/**/*.ts` 这类模式查找 | 否 |
| `grep` | 正则搜索文件内容 | 否 |
| `write_file` | 创建/覆盖文件 | 是 |
| `edit_file` | 精确替换（要求唯一匹配） | 是 |
| `bash` | 在工作目录执行命令，默认 120s 超时 | 是 |

- 所有文件工具都限制在工作目录内，`../` 与绝对路径逃逸会被拒绝。
- 授权提示会展示将执行的命令或改动预览，可选 `y` 允许 / `n` 拒绝 / `a` 本会话始终允许。
- 授权模式：`--approval writes`（默认，仅写操作询问）、`all`（全部询问）、`never`（全自动）；`-y` 等价于 `never`。
- 非交互模式默认拒绝一切需授权的工具，除非显式加 `-y`。

## 项目结构

```
src/
  main.ts      CLI 入口、参数解析、非交互运行、离线自检
  tui.ts       全屏 TUI：ANSI 渲染、输入编辑、授权框、斜杠命令
  agent.ts     多步工具调用循环、取消、用量统计、上下文压缩
  llm.ts       OpenAI 兼容 SSE 流式客户端、tool_calls 聚合、mock 模型
  tools.ts     7 个工具的实现、路径沙箱、shell 执行
  prompt.ts    系统提示与 AGENTS.md 加载
  session.ts   会话原子写入 / 恢复 / 列表
  config.ts    preset、env、配置文件
  types.ts     共享类型
  util.ts      终端宽度计算（CJK/emoji）、折行、着色、路径校验
```

## 验证

```bash
npm run check        # 离线自检：CJK 宽度、路径沙箱、流式输出、工具写文件、会话持久化、上下文压缩
npm run typecheck    # 需要 npm install -D typescript @types/node
```

`npm run check` 用内置 mock 模型跑完整链路，不需要网络或密钥。

## 后续可扩展

- Anthropic / Gemini 原生协议、MCP 工具接入
- 更完整的 Markdown 渲染与语法高亮、鼠标滚动与选择复制
- 文件改动 diff 视图与一键回滚、多会话搜索
- 工具调用并发执行、子 agent、自定义 skill / 插件系统
