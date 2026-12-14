/** 取路径末段文件名;忽略尾部斜杠。 */
export function basename(p: string): string {
  const trimmed = p.endsWith('/') ? p.replace(/\/+$/, '') : p;
  const idx = trimmed.lastIndexOf('/');
  return idx >= 0 ? trimmed.slice(idx + 1) : trimmed;
}

/** 取目录段(含尾部 `/`);根目录文件返回空串。 */
export function dirname(p: string): string {
  const idx = p.lastIndexOf('/');
  return idx >= 0 ? p.slice(0, idx + 1) : '';
}

/** 取上级目录(不含尾部 `/`)。 */
export function parentDir(p: string): string {
  const trimmed = p.endsWith('/') ? p.replace(/\/+$/, '') : p;
  const idx = trimmed.lastIndexOf('/');
  return idx >= 0 ? trimmed.slice(0, idx) : '';
}
