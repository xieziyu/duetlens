import type { Review } from '@shared/domain';
import { EDITOR_LABELS, isEditorId, preferredEditor, type EditorId } from '@shared/editor';
import type { OpenInEditorResult, ResolveFilePathResult } from '@shared/ipc';
import type { ReviewStore } from '../db/review-store';
import { listInstalledEditors } from '../env/editors';
import { run } from '../source/exec';
import { resolveGitButlerCheckout } from '../source/gitbutler-workspace';
import { resolveLocalReviewFile } from './local-file';

async function resolveReviewFile(review: Review, filePath: string) {
  let repoPath = review.repoPath;
  if (repoPath && review.source === 'gitbutler-vbranch') {
    const checkout = await resolveGitButlerCheckout(repoPath, review.sourceRef);
    if (!checkout.ok) return checkout;
    repoPath = checkout.repoPath;
  }
  const file = await resolveLocalReviewFile(repoPath, filePath);
  return file.ok ? { ...file, repoPath } : file;
}

export async function resolveReviewFilePath(
  store: ReviewStore,
  reviewId: string,
  filePath: string,
): Promise<ResolveFilePathResult> {
  const review = store.getReview(reviewId);
  if (!review) return { ok: false, message: '找不到该审核' };
  const file = await resolveReviewFile(review, filePath);
  return file.ok ? { ok: true, path: file.path } : file;
}

export async function openReviewFileInEditor(
  store: ReviewStore,
  reviewId: string,
  filePath: string,
  line?: number,
  editor?: EditorId | null,
): Promise<OpenInEditorResult> {
  const review = store.getReview(reviewId);
  if (!review) return { ok: false, message: '找不到该审核' };
  const file = await resolveReviewFile(review, filePath);
  if (!file.ok) return file;
  if (!file.realPath) return { ok: false, message: '本地文件不存在，可能已删除或当前工作区未包含此文件' };
  if (line !== undefined && (!Number.isSafeInteger(line) || line < 1)) {
    return { ok: false, message: '无效的文件行号' };
  }

  const setting = editor === undefined ? store.getUiSettings().defaultEditor : editor;
  if (setting !== null && !isEditorId(setting)) return { ok: false, message: '不支持该编辑器' };
  const selected = preferredEditor(setting, await listInstalledEditors());
  if (!selected) {
    return { ok: false, message: setting ? `未检测到 ${EDITOR_LABELS[setting]}` : '未检测到 VS Code 或 Cursor' };
  }

  // CLI 会将路径中以冒号分隔的纯数字段解释成行列号。
  const ambiguousLine =
    line !== undefined && file.realPath.split(':').slice(1).some((part) => !Number.isNaN(Number(part)));
  const args = line === undefined || ambiguousLine ? [file.realPath] : ['--goto', `${file.realPath}:${line}`];
  const sha = store.getRound(reviewId, review.currentRound)?.headSha ?? review.headRef;
  const fileChanged =
    sha && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/i.test(sha) && file.repoPath
      ? run('git', [
          '-C',
          file.repoPath,
          '--literal-pathspecs',
          'diff',
          '--name-only',
          '--no-ext-diff',
          '--no-textconv',
          sha,
          '--',
          filePath,
        ]).then(
          (output) => output.length > 0,
          () => false,
        )
      : Promise.resolve(false);
  try {
    const [, changed] = await Promise.all([run(selected.executable, args), fileChanged]);
    const warnings = [
      ...(changed ? ['本地文件与审核版本不同，行号可能有偏差'] : []),
      ...(ambiguousLine ? ['该文件名无法通过编辑器命令定位行号'] : []),
    ];
    return warnings.length ? { ok: true, warning: warnings.join('。') } : { ok: true };
  } catch {
    return { ok: false, message: `无法在 ${EDITOR_LABELS[selected.id]} 中打开文件` };
  }
}
