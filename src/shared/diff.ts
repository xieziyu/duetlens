/**
 * 结构化 diff:把 source 层拿到的 unified diff 原文解析成可渲染的文件/hunk/行模型,
 * 经 IPC 喂给 renderer 的 DiffPane。
 * 纯函数、无副作用,后端解析后把结果发给前端;renderer 只消费结构。
 */

export type DiffLineKind = 'context' | 'add' | 'del';

export interface DiffLine {
  kind: DiffLineKind;
  /** 旧侧行号;add 行为 null */
  oldLine: number | null;
  /** 新侧行号;del 行为 null(finding/discussion 锚点用新侧行号) */
  newLine: number | null;
  /** 行内容,不含前缀 +/-/空格 */
  text: string;
}

export interface DiffHunk {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  /** @@ 头之后的上下文(通常是所在函数签名),可空 */
  section: string;
  lines: DiffLine[];
}

export type FileStatus = 'added' | 'deleted' | 'modified' | 'renamed';

export interface DiffFile {
  /** 展示与锚点用路径:新侧路径(deleted 用旧侧) */
  path: string;
  /** rename 时的旧路径,否则 null */
  oldPath: string | null;
  status: FileStatus;
  /** 二进制文件无逐行 diff(hunks 为空) */
  binary: boolean;
  hunks: DiffHunk[];
  additions: number;
  deletions: number;
}

/** 解析 `@@ -a,b +c,d @@ section` 头;count 省略默认 1。 */
function parseHunkHeader(line: string): Omit<DiffHunk, 'lines'> | null {
  const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/.exec(line);
  if (!m) return null;
  return {
    oldStart: Number(m[1]),
    oldCount: m[2] === undefined ? 1 : Number(m[2]),
    newStart: Number(m[3]),
    newCount: m[4] === undefined ? 1 : Number(m[4]),
    section: m[5].trim(),
  };
}

/** 去掉 git diff 路径前缀 a/ b/(--src-prefix 等特殊场景不处理)。 */
function stripPrefix(p: string): string {
  if (p === '/dev/null') return p;
  return p.replace(/^[ab]\//, '');
}

const GIT_PATH_ESCAPES: Record<string, string> = {
  a: '\x07', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v', '"': '"', '\\': '\\',
};
const utf8 = new TextDecoder('utf-8', { ignoreBOM: true });

function decodeGitPath(path: string): string {
  if (!path.startsWith('"') || !path.endsWith('"')) return path;
  return path.slice(1, -1).replace(/(?:\\[0-3][0-7]{2})+|\\([abfnrtv"\\])/g, (escaped, char?: string) => {
    if (char) return GIT_PATH_ESCAPES[char];
    const bytes = escaped.split('\\').slice(1).map((octal) => Number.parseInt(octal, 8));
    return utf8.decode(Uint8Array.from(bytes));
  });
}

function pathFromGitHeader(header: string): string {
  // Git 不为路径中的空格加引号，同名路径可按两侧重复的名字定位分隔符。
  const samePath = /^a\/(.*) b\/\1$/.exec(header);
  if (samePath) return samePath[1];
  const prefixed = /^(?:"(?:[^"\\]|\\.)*"|[^"]+) ("(?:[^"\\]|\\.)*"|b\/[^"]+)$/.exec(header);
  const path = prefixed?.[1] ?? /^.+ (.+)$/.exec(header)?.[1] ?? '';
  return stripPrefix(decodeGitPath(path));
}

/**
 * 解析 git 风格 unified diff 原文为 DiffFile[]。
 * 支持:新增/删除/修改/重命名、二进制、多 hunk、\ No newline at end of file。
 * 未知/装饰行(index、mode、similarity 等)忽略;行号按 hunk 头累进。
 */
export function parseUnifiedDiff(raw: string): DiffFile[] {
  const files: DiffFile[] = [];
  const lines = raw.split('\n');
  let file: DiffFile | null = null;
  let hunk: DiffHunk | null = null;
  let oldNo = 0;
  let newNo = 0;

  const pushFile = (): void => {
    if (file) files.push(file);
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (line.startsWith('diff --git ')) {
      pushFile();
      file = {
        path: pathFromGitHeader(line.slice('diff --git '.length).replace(/\r$/, '')),
        oldPath: null,
        status: 'modified',
        binary: false,
        hunks: [],
        additions: 0,
        deletions: 0,
      };
      hunk = null;
      continue;
    }
    if (!file) continue;

    if (line.startsWith('@@ ')) {
      const header = parseHunkHeader(line);
      if (header) {
        hunk = { ...header, lines: [] };
        file.hunks.push(hunk);
        oldNo = header.oldStart;
        newNo = header.newStart;
        continue;
      }
    }
    if (!hunk) {
      if (line.startsWith('new file mode')) {
        file.status = 'added';
      } else if (line.startsWith('deleted file mode')) {
        file.status = 'deleted';
      } else if (line.startsWith('rename from ')) {
        file.status = 'renamed';
        file.oldPath = decodeGitPath(line.slice('rename from '.length));
      } else if (line.startsWith('rename to ')) {
        file.status = 'renamed';
        file.path = decodeGitPath(line.slice('rename to '.length));
      } else if (line.startsWith('Binary files ') || line.startsWith('GIT binary patch')) {
        file.binary = true;
      } else if (line.startsWith('--- ') || line.startsWith('+++ ')) {
        const path = stripPrefix(decodeGitPath(line.slice(4).split('\t', 1)[0].replace(/\r$/, '')));
        if (line[0] === '-') {
          if (path !== '/dev/null' && !file.oldPath) file.oldPath = path;
        } else if (path !== '/dev/null') file.path = path;
        else if (file.oldPath) file.path = file.oldPath;
      }
      continue;
    }

    // \ No newline at end of file:注记行,不占行号
    if (line.startsWith('\\')) continue;

    const marker = line[0];
    const text = line.slice(1);
    if (marker === '+') {
      hunk.lines.push({ kind: 'add', oldLine: null, newLine: newNo++, text });
      file.additions++;
    } else if (marker === '-') {
      hunk.lines.push({ kind: 'del', oldLine: oldNo++, newLine: null, text });
      file.deletions++;
    } else if (marker === ' ') {
      hunk.lines.push({ kind: 'context', oldLine: oldNo++, newLine: newNo++, text });
    }
    // 空串(末尾换行的 split 残留)与未知前缀忽略;context 空行在 git 里前导有空格,走上面分支
  }
  pushFile();
  return files;
}

/** 将 unified diff 按 `diff --git ` 切成单文件原文切片,跳过未变化文件的完整行解析。 */
function splitRawFileSections(raw: string): Map<string, string> {
  const sections = new Map<string, string>();
  const prefix = 'diff --git ';
  let idx = raw.startsWith(prefix) ? 0 : raw.indexOf(`\n${prefix}`);
  if (idx < 0) return sections;
  if (idx > 0) idx += 1;
  while (idx >= 0 && idx < raw.length) {
    const nextIdx = raw.indexOf(`\n${prefix}`, idx + prefix.length);
    const chunk = nextIdx >= 0 ? raw.slice(idx, nextIdx) : raw.slice(idx);
    const eol = chunk.indexOf('\n');
    const firstLine = (eol >= 0 ? chunk.slice(0, eol) : chunk).slice(prefix.length).replace(/\r$/, '');
    // rename/deleted 文件在 header 中路径可能由 +++/rename to 修正,留待按需精确解析时覆盖键
    sections.set(pathFromGitHeader(firstLine), chunk);
    idx = nextIdx >= 0 ? nextIdx + 1 : -1;
  }
  return sections;
}

/**
 * 两版 unified diff 之间发生改动的文件路径(复审用:上一轮 → 本轮哪些文件变了)。
 * 按「该文件的 diff 文本是否相同」判定,而非只看文件列表 —— 同一文件内容变了也要算进去。
 * 任一侧为空(首轮无上一版)时返回新版的全部文件。
 */
export function changedFilesBetween(prevRaw: string | null, nextRaw: string): string[] {
  if (prevRaw === nextRaw) return [];
  if (!prevRaw) return parseUnifiedDiff(nextRaw).map((f) => f.path);

  const prevSections = splitRawFileSections(prevRaw);
  const nextSections = splitRawFileSections(nextRaw);
  const changed: string[] = [];

  for (const [headerPath, nextChunk] of nextSections) {
    const prevChunk = prevSections.get(headerPath);
    // 字节完全一致的单文件切片无需构造 DiffLine 与指纹
    if (prevChunk === nextChunk) continue;
    const nextFile = parseUnifiedDiff(nextChunk)[0];
    if (!nextFile) continue;
    if (!prevChunk) {
      changed.push(nextFile.path);
      continue;
    }
    const prevFile = parseUnifiedDiff(prevChunk)[0];
    if (!prevFile || prevFile.path !== nextFile.path || fileFingerprint(prevFile) !== fileFingerprint(nextFile)) {
      changed.push(nextFile.path);
    }
  }
  // 上一版有、本版没有的文件:该文件的改动被撤回了,同样值得 agent 知道
  for (const [headerPath, prevChunk] of prevSections) {
    if (!nextSections.has(headerPath)) {
      const prevFile = parseUnifiedDiff(prevChunk)[0];
      if (prevFile) changed.push(prevFile.path);
    }
  }
  return changed;
}

/** 文件级指纹:状态 + 逐行内容;行号随上下文漂移也算变化,宁可多报不可漏报。 */
function fileFingerprint(f: DiffFile): string {
  const body = f.hunks
    .map((h) => `${h.newStart},${h.newCount}:${h.lines.map((l) => l.kind + l.text).join('\n')}`)
    .join('|');
  return `${f.status}:${f.binary ? 'bin' : body}`;
}
