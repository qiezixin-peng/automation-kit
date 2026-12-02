import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import {
  buildWorkstreamsForRepo,
  decideBranchRoute,
  detectBranchOverlaps,
  extractLinkedIssues,
  extractPrSummary,
  extractRouterVerdict,
  inspectLocalBranchDiff,
  listUnmergedLocalRemoteBranches,
  parseGitNumstat,
} from '../branch-intelligence.mjs';

test('extractPrSummary, extractLinkedIssues, and parseGitNumstat parse PR metadata and diffs cleanly', () => {
  const body = [
    '## 关联 Issue',
    'Closes #8',
    'Fixes #12',
    '<!-- automation-kit:idea-id:123 -->',
    '## 4-AI 接力摘要',
    '- **① 需求细化 (AI 1 · FreeLLMAPI)**：在 `doctor --json` 中补充包**版本号**输出与测试覆盖。',
    '- **② 方案评审**：通过',
  ].join('\n');

  const summary = extractPrSummary(body, 'fallback title');
  assert.equal(summary, '在 doctor --json 中补充包版本号输出与测试覆盖。');
  assert.equal(extractPrSummary('<!-- only comment -->\n## Heading', 'Fallback Title'), 'Fallback Title');
  assert.deepEqual(extractLinkedIssues(body), [8, 12]);

  const stats = parseGitNumstat('12\t3\tsrc/fanqie_collector/cli.py\n-\t-\tassets/logo.png\n5\t0\tREADME.md\n');
  assert.equal(stats.totalAdded, 17);
  assert.equal(stats.totalDeleted, 3);
  assert.equal(stats.files.length, 3);
  assert.deepEqual(stats.modules, ['fanqie_collector', 'assets', 'README.md']);
});

test('inspectLocalBranchDiff, buildWorkstreamsForRepo, and detectBranchOverlaps work against real git branches', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bi-git-'));
  const bareDir = path.join(tmpRoot, 'origin.git');
  const localDir = path.join(tmpRoot, 'repo');

  const git = (args, cwd = tmpRoot) => {
    const res = spawnSync('git', args, { cwd, encoding: 'utf8' });
    assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
    return res.stdout.trim();
  };

  try {
    git(['init', '--bare', bareDir]);
    git(['clone', bareDir, localDir]);
    git(['checkout', '-B', 'main'], localDir);
    fs.mkdirSync(path.join(localDir, 'src', 'pkg'), { recursive: true });
    fs.mkdirSync(path.join(localDir, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(localDir, 'README.md'), 'hello\n', 'utf8');
    fs.writeFileSync(path.join(localDir, 'src', 'pkg', 'cli.py'), 'def main():\n    return 0\n', 'utf8');
    git(['add', '.'], localDir);
    git(['-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-m', 'init'], localDir);
    git(['push', '-u', 'origin', 'main'], localDir);

    git(['checkout', '-b', 'ai/issue-8'], localDir);
    fs.writeFileSync(path.join(localDir, 'README.md'), 'hello\ndoc\n', 'utf8');
    fs.writeFileSync(path.join(localDir, 'src', 'pkg', 'cli.py'), 'def main():\n    return 8\n', 'utf8');
    git(['add', '.'], localDir);
    git(['-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-m', 'feat: doctor version'], localDir);
    git(['push', '-u', 'origin', 'ai/issue-8'], localDir);

    git(['checkout', 'main'], localDir);
    git(['checkout', '-b', 'ai/issue-6'], localDir);
    fs.writeFileSync(path.join(localDir, 'src', 'pkg', 'cli.py'), 'def main():\n    return 6\n', 'utf8');
    fs.writeFileSync(path.join(localDir, 'tests', 'test_ver.py'), 'def test_ok():\n    assert True\n', 'utf8');
    git(['add', '.'], localDir);
    git(['-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-m', 'feat: --version flag'], localDir);
    git(['push', '-u', 'origin', 'ai/issue-6'], localDir);

    git(['checkout', 'main'], localDir);
    git(['checkout', '-b', 'ai/no-pr-yet'], localDir);
    fs.writeFileSync(path.join(localDir, 'notes.txt'), 'draft work\n', 'utf8');
    git(['add', '.'], localDir);
    git(['-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-m', 'wip: local draft'], localDir);
    git(['push', '-u', 'origin', 'ai/no-pr-yet'], localDir);
    git(['checkout', 'main'], localDir);

    const diff8 = inspectLocalBranchDiff(localDir, 'main', 'ai/issue-8');
    assert.equal(diff8.available, true);
    assert.equal(diff8.aheadCount, 1);
    assert.equal(diff8.commits[0].subject, 'feat: doctor version');
    assert.equal(diff8.totalAdded, 2);
    assert.equal(diff8.totalDeleted, 1);

    assert.equal(inspectLocalBranchDiff(localDir, 'main', 'main').available, false);

    const workstreams = buildWorkstreamsForRepo({
      repoCfg: { repo: 'qiezixin-peng/demo', localPath: localDir, defaultBranch: 'main' },
      openPrs: [
        {
          number: 9,
          title: 'feat(doctor): version',
          html_url: 'https://github.com/qiezixin-peng/demo/pull/9',
          head: { ref: 'ai/issue-8' },
          base: { ref: 'main' },
          body: 'Closes #8\n- **① 需求细化 (AI 1)**：给 doctor 输出加版本号',
          updated_at: '2026-12-02T05:00:00Z',
        },
        {
          number: 7,
          title: 'feat(cli): --version',
          html_url: 'https://github.com/qiezixin-peng/demo/pull/7',
          head: { ref: 'ai/issue-6' },
          base: { ref: 'main' },
          body: 'Closes #6',
          updated_at: '2026-12-01T05:00:00Z',
        },
      ],
      ideas: [
        { id: 'i1', repo: 'qiezixin-peng/demo', branch: 'ai/issue-8', rawIdea: 'doctor 输出加版本', stage: 'pr_ready' },
      ],
    });

    assert.equal(workstreams.length, 3);
    const ws8 = workstreams.find((w) => w.branch === 'ai/issue-8');
    const ws6 = workstreams.find((w) => w.branch === 'ai/issue-6');
    const wsLocal = workstreams.find((w) => w.branch === 'ai/no-pr-yet');

    assert.equal(ws8.summary, '给 doctor 输出加版本号');
    assert.equal(ws8.stackedIdeas.length, 1);
    assert.equal(ws8.overlappingWith.length, 1);
    assert.equal(ws8.overlappingWith[0].branch, 'ai/issue-6');
    assert.deepEqual(ws8.overlappingWith[0].files, ['src/pkg/cli.py']);
    assert.equal(ws6.overlappingWith[0].branch, 'ai/issue-8');
    assert.equal(wsLocal.hasPr, false);

    const customOverlap = detectBranchOverlaps([
      { branch: 'a', files: [{ path: 'x.js' }] },
      { branch: 'b', files: [{ path: 'y.js' }] },
    ]);
    assert.equal(customOverlap[0].overlappingWith.length, 0);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('decideBranchRoute handles empty short-circuit, stack, new, low-confidence, hallucination guard, and failure fallback', async () => {
  const repoCfg = { repo: 'qiezixin-peng/fanqie-collector', defaultBranch: 'main' };
  const sampleWorkstreams = [
    {
      branch: 'ai/issue-8',
      pr: { number: 9, title: 'doctor version' },
      summary: 'doctor --json 增加版本号',
      files: [{ path: 'src/fanqie_collector/cli.py' }],
      commits: [{ subject: 'ai(issue-#8): doctor version' }],
    },
    {
      branch: 'ai/issue-6',
      pr: { number: 7, title: '--version flag' },
      summary: '新增 CLI --version 参数',
      files: [{ path: 'src/fanqie_collector/cli.py' }],
      commits: [{ subject: 'ai(issue-#6): version flag' }],
    },
  ];

  // 1. Short-circuit when zero unmerged workstreams
  let called = 0;
  const emptyRes = await decideBranchRoute({
    config: {},
    repoCfg,
    rawIdea: '导出 CSV',
    workstreams: [],
    invokeAgentJsonVerdictFn: async () => {
      called += 1;
      return { res: { ok: true }, verdict: null };
    },
  });
  assert.equal(called, 0);
  assert.equal(emptyRes.action, 'new');
  assert.equal(emptyRes.routedBy, 'deterministic');

  // 2. Stack recommendation
  const stackRes = await decideBranchRoute({
    config: {},
    repoCfg,
    rawIdea: '给 doctor --json 再补一个 python 版本字段',
    workstreams: sampleWorkstreams,
    invokeAgentJsonVerdictFn: async () => ({
      res: { ok: true, providerLabel: 'FreeLLMAPI (ovh/Qwen3)', routedModel: 'ovh/Qwen3' },
      verdict: extractRouterVerdict('```json\n{"action":"stack","targetBranch":"ai/issue-8","confidence":"high","reason":"两者都在改 doctor --json"}\n```'),
    }),
  });
  assert.equal(stackRes.ok, true);
  assert.equal(stackRes.action, 'stack');
  assert.equal(stackRes.targetBranch, 'ai/issue-8');

  // 3. Low confidence automatically converts to ask
  const lowConfRes = await decideBranchRoute({
    config: {},
    repoCfg,
    rawIdea: '模糊想法',
    workstreams: sampleWorkstreams,
    invokeAgentJsonVerdictFn: async () => ({
      res: { ok: true, providerLabel: 'FreeLLMAPI' },
      verdict: { action: 'stack', targetBranch: 'ai/issue-6', confidence: 'low', reason: '不确定' },
    }),
  });
  assert.equal(lowConfRes.action, 'ask');
  assert.equal(lowConfRes.targetBranch, null);

  // 4. Hard safety guard rejects hallucinated or protected `main`
  const mainGuardRes = await decideBranchRoute({
    config: {},
    repoCfg,
    rawIdea: '随便改点东西',
    workstreams: sampleWorkstreams,
    invokeAgentJsonVerdictFn: async () => ({
      res: { ok: true, providerLabel: 'FreeLLMAPI' },
      verdict: { action: 'stack', targetBranch: 'main', confidence: 'high', reason: '直接放 main' },
    }),
  });
  assert.equal(mainGuardRes.action, 'ask');
  assert.equal(mainGuardRes.targetBranch, null);

  // 5. Provider failure degrades gracefully to ask without throwing
  const failRes = await decideBranchRoute({
    config: {},
    repoCfg,
    rawIdea: '加功能',
    workstreams: sampleWorkstreams,
    invokeAgentJsonVerdictFn: async () => ({
      res: { ok: false, error: 'timeout', providerLabel: 'FreeLLMAPI' },
      verdict: null,
    }),
  });
  assert.equal(failRes.ok, false);
  assert.equal(failRes.action, 'ask');
  assert.equal(failRes.alternatives.length, 2);
});

test('listUnmergedLocalRemoteBranches queries refs/remotes/origin without trailing slash and returns timestamps and subjects', () => {
  const seenCalls = [];
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bi-for-each-ref-'));
  try {
    const res = listUnmergedLocalRemoteBranches(tmpDir, 'main', {
      runCommandFn: (_bin, args) => {
        seenCalls.push(args);
        if (args.includes('rev-parse')) {
          return { ok: true, stdout: 'abc\n' };
        }
        if (args.includes('branch')) {
          return { ok: true, stdout: '  origin/ai/idea-1\n' };
        }
        if (args.includes('for-each-ref')) {
          assert.equal(args.includes('refs/remotes/origin'), true);
          assert.equal(args.includes('refs/remotes/origin/'), false);
          assert.equal(args.some((a) => a.includes('%x1f')), false);
          return {
            ok: true,
            stdout: 'origin/ai/idea-1\t2026-12-02T10:00:00Z\tfeat: sample branch subject\n',
          };
        }
        return { ok: false, stdout: '' };
      },
    });
    assert.equal(seenCalls.some((a) => a.includes('for-each-ref')), true);
    assert.deepEqual(res, [
      {
        branch: 'ai/idea-1',
        updatedAt: '2026-12-02T10:00:00Z',
        subject: 'feat: sample branch subject',
      },
    ]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
