import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  buildCodeReviewerBrief,
  buildDeveloperBrief,
  buildRefinerBrief,
  buildSpecReviewerBrief,
  extractStructuredVerdict,
  invokeAgyJsonVerdict,
  loadIdeasStore,
  resolveTargetRepo,
  runBranchRouteRelay,
  upsertIdeaRecord,
} from '../idea-pipeline.mjs';

const SAMPLE_CONFIG = {
  repos: [
    {
      repo: 'qiezixin-peng/fanqie-collector',
      stage: 'dev',
      aliases: ['fanqie', '番茄采集', '番茄'],
      modes: ['plan', 'implement'],
      enabled: true,
    },
    {
      repo: 'qiezixin-peng/OmniSearch',
      stage: 'maintenance',
      aliases: ['omnisearch', '搜索'],
      modes: ['plan', 'implement'],
      enabled: true,
    },
    {
      repo: 'qiezixin-peng/ops-hub',
      stage: 'maintenance',
      aliases: ['ops-hub'],
      modes: ['plan'],
      enabled: true,
    },
    {
      repo: 'GeojoL/ArtCooker',
      stage: 'collab',
      aliases: ['artcooker'],
      modes: [],
      enabled: false,
      dashboardOnly: true,
      readOnly: true,
    },
  ],
};

test('resolveTargetRepo matches explicit repo, Chinese/English aliases, and rejects disabled or ambiguous targets', () => {
  const byAlias = resolveTargetRepo('帮我给番茄采集的 doctor 加上版本号', '', SAMPLE_CONFIG);
  assert.equal(byAlias.ok, true);
  assert.equal(byAlias.repoCfg.repo, 'qiezixin-peng/fanqie-collector');

  const byExplicit = resolveTargetRepo('随便改一点', 'omnisearch', SAMPLE_CONFIG);
  assert.equal(byExplicit.ok, true);
  assert.equal(byExplicit.repoCfg.repo, 'qiezixin-peng/OmniSearch');

  const rejectedCollab = resolveTargetRepo('改一下', 'GeojoL/ArtCooker', SAMPLE_CONFIG);
  assert.equal(rejectedCollab.ok, false);

  const rejectedPlanOnly = resolveTargetRepo('给 ops-hub 加功能', '', SAMPLE_CONFIG);
  assert.equal(rejectedPlanOnly.ok, false);

  const ambiguous = resolveTargetRepo('想把 omnisearch 和 番茄采集 打通', '', SAMPLE_CONFIG);
  assert.equal(ambiguous.ok, false);
  assert.match(ambiguous.error, /同时匹配多个仓库/);
});

test('extractStructuredVerdict extracts the final fenced JSON verdict cleanly', () => {
  const response = [
    '先看看示例：\n```json\n{"example": 1}\n```',
    '最终结论如下：',
    '```json',
    '{"verdict":"APPROVE","summary":"测试充分","issues":[]}',
    '```',
  ].join('\n');
  const verdict = extractStructuredVerdict(response);
  assert.equal(verdict?.verdict, 'APPROVE');
  assert.equal(verdict?.summary, '测试充分');
  assert.equal(extractStructuredVerdict('no json here'), null);
});

test('refiner, spec reviewer, and code reviewer briefs include required framing and diff references', () => {
  const refBrief = buildRefinerBrief({
    repo: 'qiezixin-peng/fanqie-collector',
    rawIdea: '加个版本号',
    clarification: '仅输出到 JSON',
    architectFeedback: '记得补单测',
    worktreePath: 'D:\\wt\\fc',
    round: 2,
  });
  assert.match(refBrief, /<USER_RAW_IDEA>[\s\S]*加个版本号[\s\S]*<\/USER_RAW_IDEA>/);
  assert.match(refBrief, /<USER_CLARIFICATION>[\s\S]*仅输出到 JSON[\s\S]*<\/USER_CLARIFICATION>/);
  assert.match(refBrief, /记得补单测/);
  assert.match(refBrief, /NON-INTERACTIVE SINGLE-SHOT TURN/);
  assert.match(refBrief, /NEVER create `implementation_plan\.md`/);

  const specBrief = buildSpecReviewerBrief({
    repo: 'qiezixin-peng/fanqie-collector',
    rawIdea: '加个版本号',
    spec: { title: 'feat(doctor): add version', proposedSolution: 'add version key' },
    worktreePath: 'D:\\wt\\fc',
  });
  assert.match(specBrief, /feat\(doctor\): add version/);
  assert.match(specBrief, /"verdict": "APPROVE"/);
  assert.match(specBrief, /NON-INTERACTIVE SINGLE-SHOT TURN/);
  assert.match(specBrief, /NEVER create `implementation_plan\.md`/);

  const revBrief = buildCodeReviewerBrief({
    repo: 'qiezixin-peng/fanqie-collector',
    issueNumber: 8,
    spec: { title: 'feat(doctor): add version', acceptanceCriteria: ['outputs version'] },
    diffFilePath: 'D:\\state\\diff.txt',
    changedFiles: ['src/fanqie_collector/doctor.py'],
    verifySummary: 'AEG passed',
    worktreePath: 'D:\\wt\\fc',
  });
  assert.match(revBrief, /D:\/state\/diff\.txt/);
  assert.match(revBrief, /src\/fanqie_collector\/doctor\.py/);
  assert.match(revBrief, /"verdict": "APPROVE"/);
  assert.match(revBrief, /Independent verification already ran above/);
  assert.match(revBrief, /NON-INTERACTIVE SINGLE-SHOT TURN/);
  assert.match(revBrief, /NEVER create `implementation_plan\.md`/);
});

test('invokeAgyJsonVerdict returns direct JSON in 1 call and repairs plan-stalled replies via 1 implement resume', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-verdict-'));
  try {
    const dirs = { briefs: tmp };
    let directCalls = [];
    const direct = invokeAgyJsonVerdict({
      config: { agyBin: 'agy' },
      wtPath: tmp,
      dirs,
      briefFile: path.join(tmp, 'brief1.md'),
      mode: 'plan',
      roleTag: 'refiner',
      ideaId: 'idea-1',
      round: 1,
      invokeAgyFn: (opts) => {
        directCalls.push(opts);
        return {
          ok: true,
          conversationId: 'conv-direct',
          response: '```json\n{"decision":"READY","title":"t"}\n```',
        };
      },
    });
    assert.equal(directCalls.length, 1);
    assert.equal(direct.verdict?.decision, 'READY');

    const repairCalls = [];
    const repaired = invokeAgyJsonVerdict({
      config: { agyBin: 'agy' },
      wtPath: tmp,
      dirs,
      briefFile: path.join(tmp, 'brief2.md'),
      mode: 'plan',
      roleTag: 'codereview',
      ideaId: 'idea-2',
      round: 1,
      invokeAgyFn: (opts) => {
        repairCalls.push(opts);
        if (repairCalls.length === 1) {
          return {
            ok: true,
            conversationId: 'conv-123',
            response: 'Please confirm if you approve this plan...',
          };
        }
        return {
          ok: true,
          conversationId: 'conv-123',
          response: '```json\n{"verdict":"APPROVE","summary":"代码完整"}\n```',
        };
      },
    });
    assert.equal(repairCalls.length, 2);
    assert.equal(repairCalls[0].mode, 'plan');
    assert.equal(repairCalls[1].mode, 'implement');
    assert.equal(repairCalls[1].resumeConversationId, 'conv-123');
    assert.equal(fs.existsSync(repairCalls[1].briefFile), true);
    assert.equal(repaired.verdict?.verdict, 'APPROVE');
    assert.equal(repaired.verdict?.summary, '代码完整');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('upsertIdeaRecord and loadIdeasStore persist ideas newest-first', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ideas-store-'));
  const storePath = path.join(tmp, 'ideas.json');
  try {
    upsertIdeaRecord(storePath, { id: 'a', createdAt: '2026-12-01T01:00:00Z', stage: 'queued' });
    upsertIdeaRecord(storePath, { id: 'b', createdAt: '2026-12-01T02:00:00Z', stage: 'pr_ready' });
    upsertIdeaRecord(storePath, { id: 'a', createdAt: '2026-12-01T01:00:00Z', stage: 'blocked' });

    const loaded = loadIdeasStore(storePath);
    assert.equal(loaded.length, 2);
    assert.equal(loaded[0].id, 'b');
    assert.equal(loaded[1].stage, 'blocked');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('buildRefinerBrief, buildSpecReviewerBrief, and buildDeveloperBrief include stacked fork-branch context when stacking', () => {
  const refBrief = buildRefinerBrief({
    repo: 'qiezixin-peng/fanqie-collector',
    rawIdea: '在这个分叉补充测试',
    worktreePath: 'D:\\wt\\fc',
    stackedBranch: 'ai/issue-8',
  });
  assert.match(refBrief, /## Stacked Fork-Branch Context/);
  assert.match(refBrief, /`ai\/issue-8`/);

  const specBrief = buildSpecReviewerBrief({
    repo: 'qiezixin-peng/fanqie-collector',
    rawIdea: '补充测试',
    spec: { title: 'test: expand coverage' },
    worktreePath: 'D:\\wt\\fc',
    stackedBranch: 'ai/issue-8',
  });
  assert.match(specBrief, /## Stacked Fork-Branch Context/);

  const devBrief = buildDeveloperBrief({
    repo: 'qiezixin-peng/fanqie-collector',
    issueNumber: 12,
    spec: { title: 't', problem: 'p', proposedSolution: 's', acceptanceCriteria: ['ok'] },
    worktreePath: 'D:\\wt\\fc',
    hasAeg: true,
    stackedBranch: 'ai/issue-8',
  });
  assert.match(devBrief, /## Stacked Fork-Branch Context/);
  assert.match(devBrief, /`ai\/issue-8`/);
});

test('runBranchRouteRelay transitions auto ideas cleanly to stack, new, or ask-blocked with candidates', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'route-relay-'));
  const ideasPath = path.join(tmp, 'ideas.json');
  const dirs = { state: tmp, logs: tmp, briefs: tmp, tmp, worktrees: tmp };
  const cfg = { notifications: { policy: 'off' } };
  const repoCfg = { repo: 'qiezixin-peng/fanqie-collector', defaultBranch: 'main' };
  const openPrs = [
    {
      number: 9,
      title: 'feat(doctor): version',
      html_url: 'https://github.com/qiezixin-peng/fanqie-collector/pull/9',
      head: { ref: 'ai/issue-8' },
      base: { ref: 'main' },
      body: 'Closes #8\n- **① 需求细化**：doctor 输出加版本',
      updated_at: '2026-12-02T05:00:00Z',
    },
  ];

  try {
    const stackRec = { id: 'r1', repo: repoCfg.repo, rawIdea: '补 doctor 测例', branchMode: 'auto', stage: 'queued' };
    const stackRes = await runBranchRouteRelay({
      config: cfg,
      repoCfg,
      dirs,
      ideaStorePath: ideasPath,
      ideaRecord: stackRec,
      fetchPrsFn: async () => openPrs,
      runCommandFn: () => ({ ok: false, stdout: '', stderr: '' }),
      decideRouteFn: async () => ({
        ok: true,
        action: 'stack',
        targetBranch: 'ai/issue-8',
        confidence: 'high',
        reason: '与 PR #9 同一模块',
        providerLabel: 'FreeLLMAPI',
      }),
    });
    assert.equal(stackRes.ok, true);
    assert.equal(stackRec.branchMode, 'stack');
    assert.equal(stackRec.targetBranch, 'ai/issue-8');
    assert.equal(stackRec.branchDecisionResolved, true);

    const askRec = { id: 'r2', repo: repoCfg.repo, rawIdea: '模糊改造', branchMode: 'auto', stage: 'queued' };
    const askRes = await runBranchRouteRelay({
      config: cfg,
      repoCfg,
      dirs,
      ideaStorePath: ideasPath,
      ideaRecord: askRec,
      fetchPrsFn: async () => openPrs,
      runCommandFn: () => ({ ok: false, stdout: '', stderr: '' }),
      decideRouteFn: async () => ({
        ok: true,
        action: 'ask',
        targetBranch: null,
        confidence: 'low',
        reason: '边界不太明确',
        question: '请选择新开还是叠加到 PR #9？',
        providerLabel: 'FreeLLMAPI',
      }),
    });
    assert.equal(askRes.ok, false);
    assert.equal(askRec.stage, 'blocked');
    assert.equal(askRec.branchDecisionResolved, false);
    assert.equal(askRec.routeCandidates.length, 1);
    assert.equal(askRec.routeCandidates[0].branch, 'ai/issue-8');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
