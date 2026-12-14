/**
 * 语法高亮:highlight.js core + 按需动态加载语言包(减少首屏 JS 解析体积),并带行级 LRU 缓存。
 * 逐行高亮(diff 行粒度),跨行结构(多行字符串/注释)不保留——diff 视图可接受。
 * hljs 的 token class 经 review-syntax.css 映射到主题的 --k/--fn/--s/... 变量。
 */
import { useEffect, useState } from 'react';
import hljs from 'highlight.js/lib/core';
import type { LanguageFn } from 'highlight.js';

const LANG_LOADERS: Record<string, () => Promise<{ default: LanguageFn }>> = {
  typescript: () => import('highlight.js/lib/languages/typescript'),
  javascript: () => import('highlight.js/lib/languages/javascript'),
  python: () => import('highlight.js/lib/languages/python'),
  rust: () => import('highlight.js/lib/languages/rust'),
  go: () => import('highlight.js/lib/languages/go'),
  java: () => import('highlight.js/lib/languages/java'),
  css: () => import('highlight.js/lib/languages/css'),
  xml: () => import('highlight.js/lib/languages/xml'),
  json: () => import('highlight.js/lib/languages/json'),
  markdown: () => import('highlight.js/lib/languages/markdown'),
  bash: () => import('highlight.js/lib/languages/bash'),
  yaml: () => import('highlight.js/lib/languages/yaml'),
  sql: () => import('highlight.js/lib/languages/sql'),
  c: () => import('highlight.js/lib/languages/c'),
  cpp: () => import('highlight.js/lib/languages/cpp'),
};

const loadedLangs = new Set<string>();
const inflightLangs = new Map<string, Promise<boolean>>();
const langListeners = new Map<string, Set<() => void>>();

/** 行级高亮结果缓存:避免流式更新 / Split 双侧 / 切 tab 时反复对同一行跑 hljs.highlight。 */
const LINE_CACHE_MAX = 8000;
const lineCache = new Map<string, string>();

const EXT_LANG: Record<string, string> = {
  ts: 'typescript',
  tsx: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  js: 'javascript',
  jsx: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  py: 'python',
  rs: 'rust',
  go: 'go',
  java: 'java',
  css: 'css',
  scss: 'css',
  less: 'css',
  html: 'xml',
  xml: 'xml',
  vue: 'xml',
  svg: 'xml',
  json: 'json',
  md: 'markdown',
  markdown: 'markdown',
  sh: 'bash',
  bash: 'bash',
  zsh: 'bash',
  yml: 'yaml',
  yaml: 'yaml',
  sql: 'sql',
  c: 'c',
  h: 'c',
  cc: 'cpp',
  cpp: 'cpp',
  hpp: 'cpp',
  cxx: 'cpp',
};

/** 由文件路径猜 hljs 语言;未知返回 null(不高亮)。 */
export function langOf(path: string): string | null {
  const dot = path.lastIndexOf('.');
  if (dot < 0) return null;
  return EXT_LANG[path.slice(dot + 1).toLowerCase()] ?? null;
}

/** 按需加载并注册语言包;已加载时同步命中。 */
export function ensureLanguage(lang: string | null): Promise<boolean> {
  if (!lang || loadedLangs.has(lang)) return Promise.resolve(true);
  const loader = LANG_LOADERS[lang];
  if (!loader) return Promise.resolve(false);
  let pending = inflightLangs.get(lang);
  if (!pending) {
    pending = loader()
      .then((mod) => {
        hljs.registerLanguage(lang, mod.default);
        loadedLangs.add(lang);
        inflightLangs.delete(lang);
        const subs = langListeners.get(lang);
        if (subs) {
          langListeners.delete(lang);
          for (const cb of subs) cb();
        }
        return true;
      })
      .catch(() => {
        inflightLangs.delete(lang);
        return false;
      });
    inflightLangs.set(lang, pending);
  }
  return pending;
}

/** 订阅某语言包是否就绪;未就绪时触发按需加载,就绪后仅重渲染使用该语言的视图。 */
export function useHighlightLanguage(lang: string | null): boolean {
  const [ready, setReady] = useState(() => !lang || loadedLangs.has(lang));
  useEffect(() => {
    if (!lang || loadedLangs.has(lang)) {
      setReady(true);
      return;
    }
    setReady(false);
    const onReady = () => setReady(true);
    let subs = langListeners.get(lang);
    if (!subs) {
      subs = new Set();
      langListeners.set(lang, subs);
    }
    subs.add(onReady);
    void ensureLanguage(lang);
    return () => {
      subs?.delete(onReady);
    };
  }, [lang]);
  return ready;
}

/** 把一行代码高亮成 HTML(hljs 已转义)。lang 未就绪或出错时返回纯转义文本。 */
export function highlightLine(text: string, lang: string | null): string {
  if (!text) return '';
  if (lang == null || !loadedLangs.has(lang)) return escapeHtml(text);
  const key = `${lang}\0${text}`;
  const hit = lineCache.get(key);
  if (hit !== undefined) return hit;
  let html: string;
  try {
    html = hljs.highlight(text, { language: lang, ignoreIllegals: true }).value;
  } catch {
    html = escapeHtml(text);
  }
  if (lineCache.size >= LINE_CACHE_MAX) {
    // 淘汰最早插入的 25%,保留热区行
    const drop = LINE_CACHE_MAX >> 2;
    let n = 0;
    for (const k of lineCache.keys()) {
      lineCache.delete(k);
      if (++n >= drop) break;
    }
  }
  lineCache.set(key, html);
  return html;
}

export function escapeHtml(s: string): string {
  return s.replace(/[&<>]/g, (c) => (c === '&' ? '&amp;' : c === '<' ? '&lt;' : '&gt;'));
}
