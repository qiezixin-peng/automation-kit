import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { setupWorktree, teardownWorktree } from '../antigravity-worker.mjs';
import {
  ensureSandboxBranch,
  ensureSandboxRollupPr,
  getSandboxAheadInfo,
  isSandboxRepo,
  tryAutoMergeIntoSandbox,
} from '../sandbox-branch.mjs';

test('isSandboxRepo, ensureSandboxBranch, and tryAutoMergeIntoSandbox enforce main protection and zero local checkout pollution', () => {
  assert.equal(isSandboxRepo({ autonomyMode: 'sandbox', sandboxBranch: 'ai/dev', defaultBranch: 'main' }), true);
  assert.equal(isSandboxRepo({ autonomyMode: 'sandbox', sandboxBranch: 'main', defaultBranch: 'main' }), false);
  assert.equal(isSandboxRepo({ autonomyMode: 'pr', sandboxBranch: 'ai/dev' }), false);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-git-'));
  const bareDir = path.join(tmpRoot, 'origin.git');
  const localDir = path.join(tmpRoot, 'local');
  const worktreesDir = path.join(tmpRoot, 'worktrees');

  const git = (args, cwd = tmpRoot) => {
    const res = spawnSync('git', args, { cwd, encoding: 'utf8' });
    assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
    return res.stdout.trim();
  };

  try {
    git(['init', '--bare', bareDir]);
    git(['clone', bareDir, localDir]);
    git(['checkout', '-B', 'main'], localDir);
    fs.writeFileSync(path.join(localDir, 'README.md'), 'clean main\n', 'utf8');
    git(['add', '.'], localDir);
    git(['-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-m', 'init'], localDir);
    git(['push', '-u', 'origin', 'main'], localDir);

    // Put an uncommitted user modification in localDir to verify ensureSandboxBranch + setupWorktree never touch it!
    fs.writeFileSync(path.join(localDir, 'README.md'), 'user local dirty work\n', 'utf8');

    const repoCfg = {
      repo: 'qiezixin-peng/demo',
      localPath: localDir,
      defaultBranch: 'main',
      autonomyMode: 'sandbox',
      sandboxBranch: 'ai/dev',
    };

    assert.throws(() => ensureSandboxBranch(repoCfg, { sandboxBranch: 'main' }), /安全拦截/);

    const ensured = ensureSandboxBranch(repoCfg);
    assert.equal(ensured.created, true);
    assert.equal(ensured.sandboxBranch, 'ai/dev');

    // Verify localDir stayed on main with user dirty edit completely preserved!
    assert.equal(git(['-C', localDir, 'rev-parse', '--abbrev-ref', 'HEAD']), 'main');
    assert.equal(fs.readFileSync(path.join(localDir, 'README.md'), 'utf8'), 'user local dirty work\n');

    // Setup a worktree branched from ai/dev, commit onto feature branch, push, and verify ahead count on ai/dev
    const wt = setupWorktree(repoCfg, worktreesDir, 'scout-1', 'implement', { baseBranch: 'ai/dev' });
    assert.equal(wt.baseBranch, 'ai/dev');
    assert.equal(wt.branchName, 'ai/issue-scout-1');
    fs.writeFileSync(path.join(wt.wtPath, 'fix.txt'), 'clean sandbox commit\n', 'utf8');
    git(['-C', wt.wtPath, 'add', '.']);
    git(['-C', wt.wtPath, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-m', 'fix: sandbox improvement']);
    git(['-C', wt.wtPath, 'push', 'origin', `${wt.branchName}:refs/heads/ai/dev`]);
    teardownWorktree(repoCfg, wt.wtPath, { createdJunctions: [] });

    const ahead = getSandboxAheadInfo(repoCfg);
    assert.equal(ahead.aheadCount, 1);
    assert.equal(ahead.commits[0].subject, 'fix: sandbox improvement');

    // tryAutoMergeIntoSandbox refuses main, draft PRs, and failed gates
    assert.deepEqual(
      tryAutoMergeIntoSandbox({ repoCfg, prNumber: 12, prBaseBranch: 'main', verifyOk: true, reviewOk: true, isDraft: false }),
      { merged: false, reason: 'protected_or_non_sandbox_base' },
    );
    assert.deepEqual(
      tryAutoMergeIntoSandbox({ repoCfg, prNumber: 12, prBaseBranch: 'ai/dev', verifyOk: true, reviewOk: true, isDraft: true }),
      { merged: false, reason: 'gates_not_satisfied' },
    );

    const calls = [];
    const okMerge = tryAutoMergeIntoSandbox({
      repoCfg,
      prNumber: 12,
      prBaseBranch: 'ai/dev',
      verifyOk: true,
      reviewOk: true,
      isDraft: false,
      ghJsonFn: () => ({ state: 'OPEN', baseRefName: 'ai/dev', headRefName: 'ai/issue-scout-1', isDraft: false }),
      runCommandFn: (bin, args) => {
        calls.push([bin, ...args]);
        return { ok: true, stdout: '' };
      },
    });
    assert.equal(okMerge.merged, true);
    assert.equal(calls[0][1], 'pr');
    assert.equal(calls[0][2], 'merge');

    // Rollup PR is ALWAYS created with --draft targeting main
    const ghCalls = [];
    const rollup = ensureSandboxRollupPr({
      repoCfg,
      tmpDir: path.join(tmpRoot, 'tmp'),
      ghJsonFn: (args) => (args.includes('list') ? [] : { number: 99, id: 'PR_NODE_99' }),
      runCommandFn: (bin, args) => {
        if (bin === 'git') return { ok: true, stdout: git(args.slice(2), args[1]) };
        ghCalls.push([bin, ...args]);
        return { ok: true, stdout: 'https://github.com/qiezixin-peng/demo/pull/99\n' };
      },
    });
    assert.equal(rollup.created, true);
    assert.equal(rollup.prNumber, 99);
    assert.equal(ghCalls[0].includes('--draft'), true);
    assert.equal(ghCalls[0][ghCalls[0].indexOf('--base') + 1], 'main');
    assert.equal(ghCalls[0][ghCalls[0].indexOf('--head') + 1], 'ai/dev');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('tryAutoMergeIntoSandbox queries live gh pr view and fails closed against main/draft/lookup failure', () => {
  const repoCfg = { repo: 'qiezixin-peng/demo', defaultBranch: 'main', autonomyMode: 'sandbox', sandboxBranch: 'ai/dev' };
  let mergeCalled = 0;

  // Spoofed caller prBaseBranch='ai/dev' must still fail closed when live PR targets main
  const mainTargetRes = tryAutoMergeIntoSandbox({
    repoCfg,
    prNumber: 88,
    prBaseBranch: 'ai/dev',
    verifyOk: true,
    reviewOk: true,
    isDraft: false,
    ghJsonFn: () => ({ state: 'OPEN', baseRefName: 'main', headRefName: 'ai/issue-88', isDraft: false }),
    runCommandFn: () => {
      mergeCalled += 1;
      return { ok: true, stdout: '' };
    },
  });
  assert.equal(mainTargetRes.merged, false);
  assert.match(mainTargetRes.reason, /live_pr_safety_refusal/);
  assert.equal(mergeCalled, 0);

  // Live PR turned back to Draft must refuse merge
  const draftRes = tryAutoMergeIntoSandbox({
    repoCfg,
    prNumber: 88,
    prBaseBranch: 'ai/dev',
    verifyOk: true,
    reviewOk: true,
    isDraft: false,
    ghJsonFn: () => ({ state: 'OPEN', baseRefName: 'ai/dev', headRefName: 'ai/issue-88', isDraft: true }),
    runCommandFn: () => {
      mergeCalled += 1;
      return { ok: true, stdout: '' };
    },
  });
  assert.equal(draftRes.merged, false);
  assert.match(draftRes.reason, /live_pr_safety_refusal/);
  assert.equal(mergeCalled, 0);

  // GitHub lookup failure fails closed
  const lookupErrRes = tryAutoMergeIntoSandbox({
    repoCfg,
    prNumber: 88,
    prBaseBranch: 'ai/dev',
    verifyOk: true,
    reviewOk: true,
    isDraft: false,
    ghJsonFn: () => {
      throw new Error('network error');
    },
    runCommandFn: () => {
      mergeCalled += 1;
      return { ok: true, stdout: '' };
    },
  });
  assert.equal(lookupErrRes.merged, false);
  assert.match(lookupErrRes.reason, /live_pr_lookup_failed/);
  assert.equal(mergeCalled, 0);
});
