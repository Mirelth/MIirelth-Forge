// 自检 suite：发布基建

import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { configWarning, loadConfig } from '../../../config/config.ts';
import { executeTool } from '../../../tools/index.ts';
import type { Harness } from '../harness.ts';

export async function infraChecks(h: Harness): Promise<void> {
  const { tmp, cfg, check } = h;
  // ---- 发布基建 ----
  const packageRoot = fileURLToPath(new URL('../../../../', import.meta.url));
  const repoRoot = path.resolve(packageRoot, '..');
  const licensePath = fs.existsSync(path.join(packageRoot, 'LICENSE'))
    ? path.join(packageRoot, 'LICENSE')
    : path.join(repoRoot, 'LICENSE');
  check('基建：MIT LICENSE 存在',
    fs.existsSync(licensePath) && fs.readFileSync(licensePath, 'utf8').includes('MIT License'));

  const pkg = JSON.parse(fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf8')) as Record<string, unknown>;
  const bin = pkg.bin as Record<string, string> | undefined;
  const engines = pkg.engines as Record<string, string> | undefined;
  const files = pkg.files as string[] | undefined;
  check('基建：package.json 可发布',
    pkg.name === 'mirelth-forge' && pkg.private !== true && pkg.license === 'MIT'
    && bin?.forge === 'dist/main.js' && engines?.node === '>=20.0.0'
    && Array.isArray(files) && files.includes('dist') && files.includes('LICENSE'),
    JSON.stringify({ name: pkg.name, bin, engines, files }));

  const tsconfig = JSON.parse(fs.readFileSync(path.join(packageRoot, 'tsconfig.json'), 'utf8')) as { compilerOptions: Record<string, unknown> };
  check('基建：tsconfig 把 .ts 导入改写成 .js 并输出到 dist',
    tsconfig.compilerOptions.rewriteRelativeImportExtensions === true
    && tsconfig.compilerOptions.outDir === 'dist'
    && tsconfig.compilerOptions.noEmit === false,
    JSON.stringify(tsconfig.compilerOptions));

  check('基建：入口带 shebang（编译后可当 bin 直接执行）',
    fs.readFileSync(path.join(packageRoot, 'src', 'main.ts'), 'utf8').startsWith('#!/usr/bin/env node'));

  const ciPath = fs.existsSync(path.join(packageRoot, '.github', 'workflows', 'ci.yml'))
    ? path.join(packageRoot, '.github', 'workflows', 'ci.yml')
    : path.join(repoRoot, '.github', 'workflows', 'ci.yml');
  const ci = fs.existsSync(ciPath) ? fs.readFileSync(ciPath, 'utf8') : '';
  check('基建：CI 覆盖三平台与多个 Node 版本',
    ci.includes('windows-latest') && ci.includes('macos-latest') && ci.includes('ubuntu-latest') && (ci.includes("'24'") || ci.includes("'20'")),
    ci.split('\n').filter((line) => line.includes('os:') || line.includes('node:')).join(' / '));
  const shell = await executeTool('bash', { command: 'node -v' }, cfg);

  check('基建：缺密钥时开场就给出可读提示',
    configWarning(loadConfig({ provider: 'openai', apiKey: '', dataDir: path.join(tmp, 'h1'), cwd: tmp }))?.includes('API key') === true
    && configWarning(loadConfig({ provider: 'openai', apiKey: 'sk-x', dataDir: path.join(tmp, 'h2'), cwd: tmp })) === null
    && configWarning(loadConfig({ provider: 'mock', dataDir: path.join(tmp, 'h3'), cwd: tmp })) === null
    && configWarning(loadConfig({ provider: 'ollama', apiKey: '', dataDir: path.join(tmp, 'h4'), cwd: tmp })) === null);
  check('基建：自定义本地端点无密钥不告警',
    configWarning(loadConfig({ provider: 'openai', apiKey: '', baseURL: 'http://127.0.0.1:8000/v1', dataDir: path.join(tmp, 'h5'), cwd: tmp })) === null
    && configWarning(loadConfig({ provider: 'openai', apiKey: '', baseURL: 'http://localhost:11434/v1', dataDir: path.join(tmp, 'h6'), cwd: tmp })) === null
    && configWarning(loadConfig({ provider: 'openai', apiKey: '', baseURL: 'https://api.example.com/v1', dataDir: path.join(tmp, 'h7'), cwd: tmp }))?.includes('API key') === true);
  check('bash 执行命令', shell.ok && /v\d+\.\d+\.\d+/.test(shell.output), shell.output.slice(0, 80));
}
