#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  ghJson,
  isProtectedBranchName,
  isSafeTargetBranchName,
  runCommand,
} from './antigravity-worker.mjs';

export const DEFAULT_SANDBOX_BRANCH = 'ai/dev';

/**
 * Resolve configured sandbox branch name (default `ai/dev`).
 */
export function getSandboxBranchName(repoCfg) {
  return String(repoCfg?.sandboxBranch || DEFAULT_SANDBOX_BRANCH).trim() || DEFAULT_SANDBOX_BRANCH;
}

/**
 * Return true ONLY when a repo explicitly runs in `sandbox` autonomyMode with a safe non-main branch name.
 */
export function isSandboxRepo(repoCfg) {
  if (!repoCfg || repoCfg.autonomyMode !== 'sandbox') return false;
  const defaultBranch = repoCfg.defaultBranch || 'main';
  const sb = getSandboxBranchName(repoCfg);
  return !isProtectedBranchName(sb, defaultBranch) && isSafeTargetBranchName(sb, defaultBranch);
}

/**
 * Ensure remote `origin/<sandboxBranch>` exists without ever touching local checkout HEAD or dirty working tree.
 */
export function ensureSandboxBranch(
  repoCfg,
  { sandboxBranch = getSandboxBranchName(repoCfg), runCommandFn = runCommand } = {},
) {
  const defaultBranch = repoCfg?.defaultBranch || 'main';
  const cleanSandbox = String(sandboxBranch || '').trim();
  if (isProtectedBranchName(cleanSandbox, defaultBranch) || !isSafeTargetBranchName(cleanSandbox, defaultBranch)) {
    throw new Error(`安全拦截：沙盒演进分支不能指向受保护主线或非法名称: ${cleanSandbox}`);
  }
  if (!repoCfg?.localPath || !fs.existsSync(path.join(repoCfg.localPath, '.git'))) {
    throw new Error(`未找到本地 Git 仓库以准备沙盒分支: ${repoCfg?.repo || '(unknown)'}`);
  }

  const remoteCheck = runCommandFn(
    'git',
    ['-C', repoCfg.localPath, 'ls-remote', '--exit-code', '--heads', 'origin', cleanSandbox],
    { allowFailure: true, timeoutMs: 30000 },
  );
  if (remoteCheck.ok) {
    return { ok: true, sandboxBranch: cleanSandbox, created: false };
  }

  runCommandFn('git', ['-C', repoCfg.localPath, 'fetch', 'origin', defaultBranch, '--prune'], { timeoutMs: 60000 });
  runCommandFn(
    'git',
    ['-C', repoCfg.localPath, 'push', 'origin', `refs/remotes/origin/${defaultBranch}:refs/heads/${cleanSandbox}`],
    { timeoutMs: 60000 },
  );
  return { ok: true, sandboxBranch: cleanSandbox, created: true };
}

/**
 * Inspect commits on `origin/<sandboxBranch>` ahead of `origin/<defaultBranch>` read-only.
 */
export function getSandboxAheadInfo(
  repoCfg,
  { sandboxBranch = getSandboxBranchName(repoCfg), runCommandFn = runCommand } = {},
) {
  const defaultBranch = repoCfg?.defaultBranch || 'main';
  if (!repoCfg?.localPath || !fs.existsSync(path.join(repoCfg.localPath, '.git'))) {
    return { ok: false, aheadCount: null, commits: [] };
  }

  runCommandFn('git', ['-C', repoCfg.localPath, 'fetch', 'origin', defaultBranch, sandboxBranch], {
    allowFailure: true,
    timeoutMs: 60000,
  });

  const countRes = runCommandFn(
    'git',
    ['-C', repoCfg.localPath, 'rev-list', '--count', `origin/${defaultBranch}..origin/${sandboxBranch}`],
    { allowFailure: true, timeoutMs: 20000 },
  );
  if (!countRes.ok) {
    return { ok: false, aheadCount: null, commits: [] };
  }
  const aheadCount = Number.parseInt(String(countRes.stdout || '0').trim(), 10) || 0;

  const logRes = runCommandFn(
    'git',
    ['-C', repoCfg.localPath, 'log', `origin/${defaultBranch}..origin/${sandboxBranch}`, '--oneline', '-n', '30'],
    { allowFailure: true, timeoutMs: 20000 },
  );
  const commits = [];
  if (logRes.ok) {
    for (const line of String(logRes.stdout || '').split(/\r?\n/)) {
      const clean = line.trim();
      if (!clean) continue;
      const sp = clean.indexOf(' ');
      commits.push({
        sha: sp > 0 ? clean.slice(0, sp) : clean,
        subject: sp > 0 ? clean.slice(sp + 1).trim() : '',
      });
    }
  }
  return { ok: true, aheadCount, commits };
}

/**
 * Squash-merge a verified & council-approved feature PR ONLY into the configured sandbox branch (NEVER into `main`).
 * Independently verifies live PR base/head/draft state directly from GitHub before merging.
 */
export function tryAutoMergeIntoSandbox({
  repoCfg,
  prNumber,
  prBaseBranch,
  sandboxBranch = getSandboxBranchName(repoCfg),
  verifyOk,
  reviewOk,
  isDraft,
  runCommandFn = runCommand,
  ghJsonFn = ghJson,
} = {}) {
  const defaultBranch = repoCfg?.defaultBranch || 'main';
  if (
    !prBaseBranch ||
    isProtectedBranchName(prBaseBranch, defaultBranch) ||
    !isSafeTargetBranchName(prBaseBranch, defaultBranch) ||
    prBaseBranch.toLowerCase() !== sandboxBranch.toLowerCase()
  ) {
    return { merged: false, reason: 'protected_or_non_sandbox_base' };
  }
  if (!verifyOk || !reviewOk || isDraft || !prNumber) {
    return { merged: false, reason: 'gates_not_satisfied' };
  }

  let livePr = null;
  try {
    livePr = ghJsonFn(['pr', 'view', String(prNumber), '--repo', repoCfg.repo, '--json', 'baseRefName,headRefName,isDraft,state']);
  } catch (err) {
    return { merged: false, reason: `live_pr_lookup_failed: ${err?.message || err}` };
  }

  const liveBase = String(livePr?.baseRefName || '').trim();
  const liveHead = String(livePr?.headRefName || '').trim();
  const liveState = String(livePr?.state || '').toUpperCase();
  if (
    !livePr ||
    liveState !== 'OPEN' ||
    livePr.isDraft === true ||
    isProtectedBranchName(liveBase, defaultBranch) ||
    !isSafeTargetBranchName(liveBase, defaultBranch) ||
    liveBase.toLowerCase() !== sandboxBranch.toLowerCase() ||
    isProtectedBranchName(liveHead, defaultBranch) ||
    liveHead.toLowerCase() === sandboxBranch.toLowerCase()
  ) {
    return {
      merged: false,
      reason: `live_pr_safety_refusal(state=${liveState},base=${liveBase},head=${liveHead},draft=${Boolean(livePr?.isDraft)})`,
    };
  }

  const res = runCommandFn(
    'gh',
    ['pr', 'merge', String(prNumber), '--repo', repoCfg.repo, '--squash', '--delete-branch'],
    { allowFailure: true, timeoutMs: 90000 },
  );
  if (!res.ok) {
    return { merged: false, reason: String(res.stderr || res.error || 'merge_failed').slice(0, 300) };
  }
  return { merged: true, reason: 'merged', sandboxBranch };
}

/**
 * Create or update ONE human-controlled Draft rollup PR (`ai/dev -> main`) listing all sandbox commits for review.
 * Never auto-merges into `main`.
 */
export function ensureSandboxRollupPr({
  repoCfg,
  sandboxBranch = getSandboxBranchName(repoCfg),
  defaultBranch = repoCfg?.defaultBranch || 'main',
  runCommandFn = runCommand,
  ghJsonFn = ghJson,
  tmpDir = os.tmpdir(),
} = {}) {
  if (isProtectedBranchName(sandboxBranch, defaultBranch) || !isSafeTargetBranchName(sandboxBranch, defaultBranch)) {
    throw new Error(`安全拦截：非法沙盒演进分支 ${sandboxBranch}`);
  }

  const ahead = getSandboxAheadInfo(repoCfg, { sandboxBranch, runCommandFn });
  if (!ahead.ok || !ahead.aheadCount || ahead.aheadCount <= 0) {
    return { ok: true, skipped: true, reason: 'not_ahead', aheadCount: ahead.aheadCount || 0, prUrl: null, prNumber: null, prNodeId: null };
  }

  const existing = ghJsonFn([
    'pr',
    'list',
    '--repo',
    repoCfg.repo,
    '--head',
    sandboxBranch,
    '--base',
    defaultBranch,
    '--state',
    'open',
    '--json',
    'number,url,id,isDraft,title',
  ]);

  const commitLines = ahead.commits.map((c) => `- \`${c.sha}\` ${c.subject}`).join('\n');
  const body = [
    `## 🛡️ AI 沙盒演进汇总（\`${sandboxBranch}\` → \`${defaultBranch}\`）`,
    ``,
    `> 本 PR **永远不会自动合并**。所有 AI 主动修复与研发交付都会先通过独立测试与跨家族多模型复核后，合入并行沙盒线 \`${sandboxBranch}\`；你的正式主线 \`${defaultBranch}\` 与本地工作区始终保持纯净未动。`,
    ``,
    `- **累计领先提交数**：${ahead.aheadCount} 个`,
    ``,
    `### 沙盒线已收容的演进提交`,
    commitLines,
    ``,
    `### 你随时拥有的控制权`,
    `- **验收放行**：确认整体改动符合预期后，点 Ready for review + **Squash and merge** 即可干净并入 \`${defaultBranch}\`。`,
    `- **发现更优方案 / 一键丢弃**：直接 Close 本 PR 并删除 \`${sandboxBranch}\`（\`git push origin --delete ${sandboxBranch}\`），\`${defaultBranch}\` 毫发无损，下一轮自动从纯净主线重来。`,
    `<!-- sandbox-rollup:${sandboxBranch} -->`,
  ].join('\n');

  fs.mkdirSync(tmpDir, { recursive: true });
  const bodyFile = path.join(tmpDir, `sandbox-rollup-${Date.now()}.md`);
  fs.writeFileSync(bodyFile, body, 'utf8');

  try {
    if (Array.isArray(existing) && existing.length > 0) {
      const pr = existing[0];
      runCommandFn('gh', ['pr', 'edit', String(pr.number), '--repo', repoCfg.repo, '--body-file', bodyFile], {
        timeoutMs: 60000,
      });
      return {
        ok: true,
        skipped: false,
        created: false,
        aheadCount: ahead.aheadCount,
        prNumber: pr.number,
        prUrl: pr.url,
        prNodeId: pr.id || null,
      };
    }

    const shortName = repoCfg.shortName || String(repoCfg.repo || '').split('/').pop();
    const prUrl = runCommandFn(
      'gh',
      [
        'pr',
        'create',
        '--repo',
        repoCfg.repo,
        '--base',
        defaultBranch,
        '--head',
        sandboxBranch,
        '--title',
        `chore(ai-sandbox): ${shortName} 沙盒演进线汇总 (${sandboxBranch} → ${defaultBranch})`,
        '--body-file',
        bodyFile,
        '--draft',
      ],
      { timeoutMs: 90000 },
    ).stdout.trim();

    let prNumber = null;
    let prNodeId = null;
    if (prUrl) {
      try {
        const info = ghJsonFn(['pr', 'view', prUrl, '--json', 'number,id']);
        prNumber = info?.number || null;
        prNodeId = info?.id || null;
      } catch {
        // Non-fatal.
      }
    }
    return {
      ok: true,
      skipped: false,
      created: true,
      aheadCount: ahead.aheadCount,
      prNumber,
      prUrl,
      prNodeId,
    };
  } finally {
    fs.rmSync(bodyFile, { force: true });
  }
}
