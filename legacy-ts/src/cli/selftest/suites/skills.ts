// 自检 suite：Skills 加载与渐进披露

import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../../../config/config.ts';
import { buildSystemPrompt } from '../../../prompt.ts';
import { executeTool } from '../../../tools/index.ts';
import { loadSkills, parseFrontmatter, skillIndexText, useSkillTool } from '../../../tools/skills.ts';
import type { Harness } from '../harness.ts';

export async function skillsChecks(h: Harness): Promise<void> {
  const { tmp, check } = h;
  // ---- Skills ----
  {
    const skillRoot = path.join(tmp, 'skillwork');
    const skillHome = path.join(tmp, 'skillhome');
    fs.mkdirSync(path.join(skillRoot, '.forge', 'skills', 'review'), { recursive: true });
    fs.mkdirSync(path.join(skillHome, 'skills', 'deploy'), { recursive: true });
    // 全局：目录形式 + 单文件形式
    fs.writeFileSync(path.join(skillHome, 'skills', 'deploy', 'SKILL.md'),
      '---\nname: deploy\ndescription: 部署流程检查单\n---\n部署前先跑测试。\n');
    fs.writeFileSync(path.join(skillHome, 'skills', 'deploy', 'checklist.md'), '1. 测试\n2. 构建\n');
    fs.writeFileSync(path.join(skillHome, 'skills', 'notes.md'), '# 记笔记\n用简洁条目记录。\n');
    // 项目级：同名覆盖全局 deploy
    fs.writeFileSync(path.join(skillRoot, '.forge', 'skills', 'review', 'SKILL.md'),
      '---\ndescription: 项目代码审查\n---\n按本项目规范审查 $ARGUMENTS 无关，直接看 diff。\n');
    fs.writeFileSync(path.join(skillRoot, '.forge', 'skills', 'deploy.md'), '项目级部署：先过 CI。\n');
    const skillCfg = loadConfig({ provider: 'mock', dataDir: skillHome, cwd: skillRoot, yes: true });
    const skills = loadSkills(skillCfg);
    check('skills：目录/单文件两种形式都加载', skills.length === 3, skills.map((s) => s.name).join(','));
    const deploy = skills.find((s) => s.name === 'deploy');
    check('skills：项目级同名覆盖全局', deploy?.source === 'project' && deploy?.dir === null);
    const fm = parseFrontmatter('---\nname: x\ndescription: "带引号"\n---\n正文');
    check('skills：frontmatter 解析（含引号剥离）', fm.name === 'x' && fm.description === '带引号' && fm.body === '正文');
    const noFm = parseFrontmatter('# 标题\n正文');
    check('skills：无 frontmatter 时正文完整', noFm.body === '# 标题\n正文' && noFm.name === undefined);
    const index = skillIndexText(skills);
    check('skills：系统提示只注入名称+描述（渐进披露）',
      index.includes('deploy') && index.includes('项目代码审查') && !index.includes('部署前先跑测试') && !index.includes('按本项目规范审查'));
    const promptWithSkills = buildSystemPrompt(skillCfg);
    check('skills：清单进入系统提示', promptWithSkills.includes('<skills>') && promptWithSkills.includes('use_skill'));
    const loaded = useSkillTool({ name: 'review' }, skillCfg);
    check('skills：use_skill 加载完整正文', loaded.ok && loaded.output.includes('按本项目规范审查'), loaded.output.slice(0, 80));
    const res = useSkillTool({ name: 'deploy' }, skillCfg);
    check('skills：项目级单文件技能无资源', res.ok && res.output.includes('先过 CI'));
    // 全局 deploy 被覆盖，换个全局目录技能验证资源读取：直接用 notes 不行（单文件），重建一个未被覆盖的
    fs.mkdirSync(path.join(skillHome, 'skills', 'ops'), { recursive: true });
    fs.writeFileSync(path.join(skillHome, 'skills', 'ops', 'SKILL.md'), '---\ndescription: 运维手册\n---\n见附带脚本。\n');
    fs.writeFileSync(path.join(skillHome, 'skills', 'ops', 'run.sh'), 'echo ops\n');
    const withRes = useSkillTool({ name: 'ops' }, skillCfg);
    check('skills：正文列出附带资源', withRes.ok && withRes.output.includes('run.sh'));
    const readRes = useSkillTool({ name: 'ops', resource: 'run.sh' }, skillCfg);
    check('skills：resource 参数读取附带文件', readRes.ok && readRes.output.includes('echo ops'));
    const escRes = useSkillTool({ name: 'ops', resource: '../../../etc/passwd' }, skillCfg);
    check('skills：资源路径越界被拒绝', !escRes.ok && escRes.output.includes('超出'), escRes.output.slice(0, 80));
    const unknown = useSkillTool({ name: 'nope' }, skillCfg);
    check('skills：未知技能列出可用清单', !unknown.ok && unknown.output.includes('ops'));
    const viaTool = await executeTool('use_skill', { name: 'review' }, skillCfg);
    check('skills：已注册为只读工具', viaTool.ok && viaTool.output.includes('审查'));
  }
}
