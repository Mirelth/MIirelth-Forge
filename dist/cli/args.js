import path from 'node:path';
export const HELP = `Forge · 终端里的 AI 编程助手

用法：
  forge                         启动全屏 TUI
  forge "问题"                  在 TUI 中直接提问
  forge run "问题"              单次执行，结果输出到 stdout（适合管道/脚本）
  forge -p "问题"               同 run，强制非交互
  forge -c                      恢复本项目最近一次会话
  forge -s <会话id>             恢复指定会话

参数：
  --provider <名称>   openai / anthropic / gemini / deepseek / moonshot / ollama / mock
  --base-url <URL>     接口地址
  --model <名称>       模型名
  --cwd <目录>         工作目录（文件工具的沙箱根目录）
  --approval <模式>    all | writes（默认）| never
  -y, --yes            自动批准所有工具调用（非交互脚本常用）
  --print              强制非交互输出
  --list-sessions      列出本项目的会话
  --init-config        生成默认配置文件（不含密钥）
  --selftest           离线自检：mock 模型 + 工具链路 + 会话持久化
  -h, --help           显示帮助
  -v, --version        显示版本

环境变量：
  FORGE_API_KEY / OPENAI_API_KEY   API 密钥（不同 provider 也支持各自的环境变量）
  FORGE_BASE_URL / OPENAI_BASE_URL 接口地址
  FORGE_MODEL                      模型名
  FORGE_PROVIDER                   服务商
  FORGE_HOME                       数据目录（默认 ~/.forge）

示例：
  FORGE_API_KEY=sk-... forge
  forge --provider mock                 # 无需联网的完整演示
  forge --provider ollama --model qwen2.5-coder:7b
  forge run "解释这个仓库的结构" | less`;
export function parseArgs(argv) {
    const cli = {
        overrides: {},
        print: false,
        continueSession: false,
        selftest: false,
        list: false,
        initConfig: false,
        help: false,
        version: false,
    };
    const positional = [];
    const take = (i, flag) => {
        const inline = flag.includes('=') ? flag.slice(flag.indexOf('=') + 1) : undefined;
        if (inline !== undefined)
            return [inline, i];
        const next = argv[i + 1];
        if (!next || next.startsWith('-'))
            throw new Error(`参数 ${flag} 缺少值`);
        return [next, i + 1];
    };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        const flag = arg.split('=')[0];
        switch (flag) {
            case '-h':
            case '--help':
                cli.help = true;
                break;
            case '-v':
            case '--version':
                cli.version = true;
                break;
            case '-c':
            case '--continue':
                cli.continueSession = true;
                break;
            case '-y':
            case '--yes':
                cli.overrides.yes = true;
                break;
            case '-p':
            case '--prompt': {
                const [value, next] = take(i, arg);
                cli.prompt = value;
                cli.print = true;
                i = next;
                break;
            }
            case '-s':
            case '--session': {
                const [value, next] = take(i, arg);
                cli.sessionId = value;
                i = next;
                break;
            }
            case '--provider': {
                const [v, n] = take(i, arg);
                cli.overrides.provider = v;
                i = n;
                break;
            }
            case '--base-url': {
                const [v, n] = take(i, arg);
                cli.overrides.baseURL = v;
                i = n;
                break;
            }
            case '--model': {
                const [v, n] = take(i, arg);
                cli.overrides.model = v;
                i = n;
                break;
            }
            case '--cwd': {
                const [v, n] = take(i, arg);
                cli.overrides.cwd = path.resolve(v);
                i = n;
                break;
            }
            case '--approval': {
                const [v, n] = take(i, arg);
                if (v !== 'all' && v !== 'writes' && v !== 'never')
                    throw new Error(`无效的 --approval: ${v}`);
                cli.overrides.approval = v;
                i = n;
                break;
            }
            case '--print':
                cli.print = true;
                break;
            case '--selftest':
                cli.selftest = true;
                break;
            case '--list-sessions':
                cli.list = true;
                break;
            case '--init-config':
                cli.initConfig = true;
                break;
            default:
                if (arg.startsWith('-'))
                    throw new Error(`未知参数: ${arg}`);
                positional.push(arg);
        }
    }
    if (positional[0] === 'run') {
        positional.shift();
        cli.print = true;
    }
    if (positional.length > 0 && !cli.prompt)
        cli.prompt = positional.join(' ');
    return cli;
}
