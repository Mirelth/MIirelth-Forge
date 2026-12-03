import fs from 'node:fs';
import path from 'node:path';

/** 真实路径是否仍在工作目录内（按路径分量比较，避免前缀误判） */
function withinReal(realCwd: string, real: string): boolean {
  const rel = path.relative(realCwd, real);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

/**
 * 把用户给出的路径限制在工作目录内，拒绝 ../ 与绝对路径逃逸。
 * 字符串检查之外再用 realpath 校验：工作目录内的符号链接/junction
 * 指向外部时同样拒绝，读写都逃不出去。
 */
export function resolveWithin(cwd: string, target: string): string {
  const abs = path.resolve(cwd, target);
  const rel = path.relative(cwd, abs);
  if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
    throw new Error(`路径超出工作目录，已拒绝：${target}`);
  }
  // cwd 本身可能是符号链接（如 macOS 的 /tmp），两边都取真实路径再比。
  // 解析失败（目录不存在、无权限）时不能退回纯字符串检查——那会放过符号链接逃逸
  let realCwd: string;
  try {
    realCwd = fs.realpathSync(cwd);
  } catch (err) {
    throw new Error(`无法解析工作目录的真实路径，已拒绝文件操作：${err instanceof Error ? err.message : String(err)}`);
  }
  try {
    if (!withinReal(realCwd, fs.realpathSync(abs))) {
      throw new Error(`路径经由符号链接指向工作目录之外，已拒绝：${target}`);
    }
    return abs;
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('路径经由符号链接')) throw err;
    // 目标尚不存在（新建文件）：向上找最近的已存在祖先，校验它再拼回剩余部分
    let ancestor = path.dirname(abs);
    const rest: string[] = [path.basename(abs)];
    for (;;) {
      try {
        const realAncestor = fs.realpathSync(ancestor);
        if (!withinReal(realCwd, path.join(realAncestor, ...rest))) {
          throw new Error(`路径经由符号链接指向工作目录之外，已拒绝：${target}`);
        }
        return abs;
      } catch (e) {
        if (e instanceof Error && e.message.startsWith('路径经由符号链接')) throw e;
        const parent = path.dirname(ancestor);
        if (parent === ancestor) return abs; // 到根仍不存在，交给后续 fs 操作报可读错误
        rest.unshift(path.basename(ancestor));
        ancestor = parent;
      }
    }
  }
}

export function relativeDisplay(cwd: string, abs: string): string {
  const rel = path.relative(cwd, abs);
  return rel === '' ? '.' : rel;
}

export function isBinary(buf: Buffer): boolean {
  const sample = buf.subarray(0, 8192);
  for (const byte of sample) if (byte === 0) return true;
  return false;
}
