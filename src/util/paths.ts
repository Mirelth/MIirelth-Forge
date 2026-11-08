import path from 'node:path';

/** 把用户给出的路径限制在工作目录内，拒绝 ../ 与绝对路径逃逸 */
export function resolveWithin(cwd: string, target: string): string {
  const abs = path.resolve(cwd, target);
  const rel = path.relative(cwd, abs);
  if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
    throw new Error(`路径超出工作目录，已拒绝：${target}`);
  }
  return abs;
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
