import { app, BrowserWindow, dialog, ipcMain, nativeImage, shell } from 'electron';
import { writeFile } from 'node:fs/promises';
import process from 'node:process';
import {
  IpcChannels,
  IpcEvents,
  type AppInfo,
  type DiffStatInput,
  type DiscussionAnchor,
  type AddFindingInput,
  type FindingEditInput,
  type OpenExternalResult,
  type RerunInput,
  type ReviewEvent,
  type ReviewStartInput,
  type ReviewStartProgress,
  type StartScanInput,
  type SubmitReviewInput,
} from '@shared/ipc';
import type { AgentKind, ReviewUiState, Triage, UiSettings } from '@shared/domain';
import type { EditorId, EditorInfo } from '@shared/editor';
import type { EnvCheckOptions } from '@shared/environment';
import type { PromptSaveInput } from '@shared/prompt';
import type { ReviewManager } from '../review/review-manager';
import type { Updater } from '../update/updater';
import {
  checkGhAuth,
  diffStat,
  getRepoRemote,
  inferLocalRepo,
  inspectRepo,
  listLocalBranches,
  listOpenPrs,
  listPrCommits,
  prBaseChain,
  previewPr,
  resolvePrUrl,
} from '../source/source-discovery';
import { listInstalledEditors } from '../env/editors';

export interface IpcDeps {
  manager: ReviewManager;
  /** 把领域事件推给所有 renderer(main 提供,通常遍历 BrowserWindow) */
  broadcast: (channel: string, payload: unknown) => void;
  updater: Updater;
}

/** 注册 main 侧全部 IPC handler,并把 ReviewManager 事件转发给 renderer。 */
export function registerIpcHandlers({ manager, broadcast, updater }: IpcDeps): void {
  ipcMain.handle(IpcChannels.appGetInfo, (): AppInfo => ({
    name: app.getName(),
    version: app.getVersion(),
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node,
    platform: process.platform,
  }));

  ipcMain.handle(IpcChannels.appCheckEnvironment, (_e, opts?: EnvCheckOptions) =>
    manager.checkEnvironment(opts),
  );

  ipcMain.handle(IpcChannels.reviewList, () => manager.listReviews());
  ipcMain.handle(IpcChannels.reviewListRecent, () => manager.listRecentReviews());
  ipcMain.handle(IpcChannels.reviewGet, (_e, id: string) => manager.getReview(id));
  ipcMain.handle(IpcChannels.reviewFindings, (_e, reviewId: string) => manager.getFindings(reviewId));
  ipcMain.handle(IpcChannels.reviewDiff, (_e, reviewId: string) => manager.getDiff(reviewId));
  ipcMain.handle(IpcChannels.reviewLatestDiff, (_e, reviewId: string) => manager.getLatestDiff(reviewId));
  ipcMain.handle(IpcChannels.reviewFileContent, (_e, reviewId: string, path: string) =>
    manager.getFileContent(reviewId, path),
  );
  ipcMain.handle(IpcChannels.reviewDiscussions, (_e, reviewId: string) => manager.getDiscussions(reviewId));
  ipcMain.handle(IpcChannels.reviewMessages, (_e, discussionId: string) => manager.getMessages(discussionId));
  ipcMain.handle(IpcChannels.reviewStart, (_e, input: ReviewStartInput) => {
    const startId = input.startId;
    return manager.startReview(
      {
        source: input.source,
        ref: input.ref,
        repoPath: input.repoPath ?? '',
        baseRef: input.baseRef,
        headRef: input.headRef,
        agent: input.agent,
        model: input.model,
        reasoningEffort: input.reasoningEffort,
        intensity: input.intensity,
        context: input.context,
      },
      startId
        ? (stage) =>
            broadcast(IpcEvents.reviewStartProgress, { startId, stage } satisfies ReviewStartProgress)
        : undefined,
    );
  });
  ipcMain.handle(IpcChannels.reviewRerun, (_e, reviewId: string, input?: RerunInput) => {
    const { startId, ...rest } = input ?? {};
    return manager.rerunReview(
      reviewId,
      rest,
      startId
        ? (stage) =>
            broadcast(IpcEvents.reviewStartProgress, { startId, stage } satisfies ReviewStartProgress)
        : undefined,
    );
  });
  ipcMain.handle(IpcChannels.reviewRetryRound, (_e, reviewId: string) => manager.retryRound(reviewId));
  ipcMain.handle(IpcChannels.reviewStopScan, (_e, reviewId: string) => manager.stopScan(reviewId));
  ipcMain.handle(IpcChannels.reviewStopReply, (_e, reviewId: string, discussionId: string) =>
    manager.stopReply(reviewId, discussionId),
  );
  ipcMain.handle(IpcChannels.reviewRounds, (_e, reviewId: string) => manager.getRounds(reviewId));
  ipcMain.handle(IpcChannels.reviewListScopes, (_e, parentId: string) => manager.listScopes(parentId));
  ipcMain.handle(IpcChannels.reviewOpenScope, (_e, parentId: string, sha: string) =>
    manager.openScope(parentId, sha),
  );
  ipcMain.handle(IpcChannels.reviewStartScan, (_e, reviewId: string, input?: StartScanInput) => {
    const { startId, ...rest } = input ?? {};
    return manager.startScan(
      reviewId,
      rest,
      startId
        ? (stage) =>
            broadcast(IpcEvents.reviewStartProgress, { startId, stage } satisfies ReviewStartProgress)
        : undefined,
    );
  });
  ipcMain.handle(IpcChannels.reviewScopePending, (_e, reviewId: string) => manager.scopePending(reviewId));
  ipcMain.handle(IpcChannels.reviewResume, (_e, reviewId: string) => manager.resumeReview(reviewId));
  ipcMain.handle(IpcChannels.reviewCapacity, () => manager.getLiveCapacity());
  ipcMain.handle(IpcChannels.reviewRelease, (_e, reviewId: string) => manager.disposeReview(reviewId));
  ipcMain.handle(IpcChannels.reviewDelete, (_e, reviewId: string) => manager.deleteReview(reviewId));
  ipcMain.handle(IpcChannels.reviewAddDiscussion, (_e, reviewId: string, anchor?: DiscussionAnchor | null) =>
    manager.addUserDiscussion(reviewId, anchor),
  );
  ipcMain.handle(IpcChannels.reviewSendMessage, (_e, reviewId: string, discussionId: string, text: string) =>
    manager.sendMessage(reviewId, discussionId, text),
  );
  ipcMain.handle(IpcChannels.reviewClearDiscussion, (_e, reviewId: string, discussionId: string) =>
    manager.clearDiscussion(reviewId, discussionId),
  );
  ipcMain.handle(IpcChannels.reviewProposals, (_e, reviewId: string) => manager.getProposals(reviewId));
  ipcMain.handle(IpcChannels.reviewApplyProposal, (_e, reviewId: string, proposalId: string) =>
    manager.applyProposal(reviewId, proposalId),
  );
  ipcMain.handle(IpcChannels.reviewSkipProposal, (_e, reviewId: string, proposalId: string) =>
    manager.skipProposal(reviewId, proposalId),
  );
  ipcMain.handle(IpcChannels.reviewUndoProposal, (_e, reviewId: string, proposalId: string) =>
    manager.undoProposal(reviewId, proposalId),
  );
  ipcMain.handle(
    IpcChannels.reviewSetTriage,
    (_e, reviewId: string, findingId: string, triage: Triage, reason?: string | null) =>
      manager.setTriage(reviewId, findingId, triage, reason),
  );
  ipcMain.handle(IpcChannels.reviewSetFindingAnchor, (_e, reviewId: string, findingId: string, line: number) =>
    manager.setFindingAnchor(reviewId, findingId, line),
  );
  ipcMain.handle(IpcChannels.reviewAddFinding, (_e, reviewId: string, input: AddFindingInput) =>
    manager.addManualFinding(reviewId, input),
  );
  ipcMain.handle(IpcChannels.reviewPromoteDiscussion, (_e, reviewId: string, discussionId: string) =>
    manager.promoteDiscussion(reviewId, discussionId),
  );
  ipcMain.handle(IpcChannels.reviewUpdateFinding, (_e, reviewId: string, input: FindingEditInput) =>
    manager.updateFinding(reviewId, input),
  );
  ipcMain.handle(IpcChannels.reviewSubmit, (_e, reviewId: string, input: SubmitReviewInput) =>
    manager.submitReview(reviewId, input),
  );
  // 外链只接受自己拼出的 github.com PR 地址,不透传任意 renderer 字符串给 openExternal。
  ipcMain.handle(IpcChannels.reviewOpenInBrowser, async (_e, reviewId: string): Promise<OpenExternalResult> => {
    const review = await manager.getReview(reviewId);
    if (!review) return { ok: false, message: '找不到该审核' };
    if (review.source !== 'github-pr') return { ok: false, message: '该来源没有可打开的网页' };
    try {
      const url = await resolvePrUrl(review.sourceRef, review.repoPath ?? undefined);
      await shell.openExternal(url);
      return { ok: true, url };
    } catch (e) {
      return { ok: false, message: (e as Error).message };
    }
  });
  ipcMain.handle(IpcChannels.reviewResolveFilePath, (_e, reviewId: string, path: string) =>
    manager.resolveFilePath(reviewId, path),
  );
  ipcMain.handle(IpcChannels.reviewOpenInEditor, (_e, reviewId: string, path: string, line?: number, editor?: EditorId | null) =>
    manager.openInEditor(reviewId, path, line, editor),
  );
  ipcMain.handle(IpcChannels.reviewGetUiState, (_e, reviewId: string) =>
    manager.getReviewUiState(reviewId),
  );
  ipcMain.handle(IpcChannels.reviewSaveUiState, (_e, reviewId: string, state: ReviewUiState) =>
    manager.saveReviewUiState(reviewId, state),
  );
  ipcMain.handle(IpcChannels.reviewGetActiveScope, (_e, reviewId: string) =>
    manager.getActiveScope(reviewId),
  );
  ipcMain.handle(IpcChannels.reviewSetActiveScope, (_e, reviewId: string, scope: string | null) =>
    manager.setActiveScope(reviewId, scope),
  );

  ipcMain.handle(IpcChannels.uiGetSettings, () => manager.getUiSettings());
  ipcMain.handle(IpcChannels.uiSaveSettings, (_e, settings: UiSettings) => manager.saveUiSettings(settings));
  let editorsCache: { at: number; list: EditorInfo[] } | null = null;
  const EDITORS_CACHE_TTL_MS = 60_000;
  ipcMain.handle(IpcChannels.uiListEditors, async (): Promise<EditorInfo[]> => {
    if (editorsCache && Date.now() - editorsCache.at < EDITORS_CACHE_TTL_MS) {
      return editorsCache.list;
    }
    const editors = await listInstalledEditors();
    const list = await Promise.all(
      editors.map(async ({ id, iconPath }) => {
        const image = await nativeImage.createThumbnailFromPath(iconPath, { width: 64, height: 64 }).catch(() => null);
        return { id, icon: image && !image.isEmpty() ? image.toDataURL() : null };
      }),
    );
    editorsCache = { at: Date.now(), list };
    return list;
  });

  ipcMain.handle(IpcChannels.updateGetStatus, () => updater.getStatus());
  ipcMain.handle(IpcChannels.updateCheck, () => updater.check());
  ipcMain.handle(IpcChannels.updateInstall, () => updater.install());

  ipcMain.handle(IpcChannels.agentListModels, (_e, agent: AgentKind) => manager.listModels(agent));

  ipcMain.handle(IpcChannels.sourceCheckGhAuth, () => checkGhAuth());
  ipcMain.handle(IpcChannels.sourcePreviewPr, (_e, ref: string, repoPath?: string) => previewPr(ref, repoPath));
  ipcMain.handle(IpcChannels.sourceListOpenPrs, (_e, opts: { nwo?: string; repoPath?: string }) => listOpenPrs(opts));
  ipcMain.handle(IpcChannels.sourceGetRepoRemote, (_e, repoPath: string) => getRepoRemote(repoPath));
  ipcMain.handle(IpcChannels.sourceInferLocalRepo, (_e, nwo: string) =>
    inferLocalRepo(nwo, manager.listRepoPaths()),
  );
  ipcMain.handle(IpcChannels.sourceListLocalBranches, (_e, repoPath: string, baseRef?: string) =>
    listLocalBranches(repoPath, baseRef),
  );
  ipcMain.handle(IpcChannels.sourceInspectRepo, (_e, repoPath: string) => inspectRepo(repoPath));
  ipcMain.handle(IpcChannels.sourceListRepoPaths, () => manager.listRepoPaths());
  ipcMain.handle(IpcChannels.sourceDiffStat, (_e, input: DiffStatInput) =>
    diffStat({
      source: input.source,
      ref: input.ref,
      baseRef: input.baseRef,
      headRef: input.headRef,
      repoPath: input.repoPath ?? '',
    }),
  );
  ipcMain.handle(IpcChannels.sourcePrBaseChain, (_e, ref: string, repoPath?: string) => prBaseChain(ref, repoPath));
  ipcMain.handle(IpcChannels.sourceListPrCommits, (_e, ref: string, repoPath?: string) =>
    listPrCommits(ref, repoPath),
  );

  ipcMain.handle(IpcChannels.promptGet, (_e, cwd?: string) => manager.getReviewPrompt(cwd));
  ipcMain.handle(IpcChannels.promptSave, (_e, input: PromptSaveInput) => manager.saveReviewPrompt(input));

  // ⌘W 落在没有 tab 可关的屏上时的回落:renderer 认不出「关窗」这件事,只能回来找 main
  ipcMain.handle(IpcChannels.windowClose, (e) => {
    BrowserWindow.fromWebContents(e.sender)?.close();
  });

  ipcMain.handle(IpcChannels.dialogPickDirectory, async () => {
    const win = BrowserWindow.getFocusedWindow();
    const opts = { properties: ['openDirectory' as const] };
    const res = win
      ? await dialog.showOpenDialog(win, opts)
      : await dialog.showOpenDialog(opts);
    return res.canceled || res.filePaths.length === 0 ? null : res.filePaths[0];
  });

  ipcMain.handle(IpcChannels.dialogPickFile, async () => {
    const win = BrowserWindow.getFocusedWindow();
    const opts = { properties: ['openFile' as const] };
    const res = win
      ? await dialog.showOpenDialog(win, opts)
      : await dialog.showOpenDialog(opts);
    return res.canceled || res.filePaths.length === 0 ? null : res.filePaths[0];
  });

  ipcMain.handle(IpcChannels.dialogSaveTextFile, async (_e, defaultName: string, content: string) => {
    const win = BrowserWindow.getFocusedWindow();
    const opts = {
      defaultPath: defaultName,
      filters: [{ name: 'Markdown', extensions: ['md'] }],
    };
    const res = win ? await dialog.showSaveDialog(win, opts) : await dialog.showSaveDialog(opts);
    if (res.canceled || !res.filePath) return null;
    await writeFile(res.filePath, content, 'utf8');
    return res.filePath;
  });

  manager.on('review-event', (e: ReviewEvent) => broadcast(IpcEvents.reviewEvent, e));
}
