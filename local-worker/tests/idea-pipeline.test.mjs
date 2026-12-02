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
  buildUpdatedDraftBody,
  extractStructuredVerdict,
  invokeAgyJsonVerdict,
  loadIdeasStore,
  resolveTargetRepo,
  runBranchRouteRelay,
  runDevAndCodeReviewRelay,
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

test('buildUpdatedDraftBody preserves user text cleanly across repeated status updates', () => {
  const first = buildUpdatedDraftBody('[ArtCooker] 加一个批量导出按钮\n保留原有列表排序', '### 🔵 开发中');
  assert.match(first, /\[ArtCooker\] 加一个批量导出按钮/);
  assert.match(first, /保留原有列表排序/);
  assert.match(first, /<!-- autopilot-status -->/);
  assert.match(first, /🔵 开发中/);

  const second = buildUpdatedDraftBody(first, '### 🟣 Waiting Review');
  assert.equal((second.match(/<!-- autopilot-status -->/g) || []).length, 1);
  assert.match(second, /保留原有列表排序/);
  assert.doesNotMatch(second, /🔵 开发中/);
  assert.match(second, /🟣 Waiting Review/);
});

test('runDevAndCodeReviewRelay runs multi-model failure diagnosis on pass 2+, stops on stagnation, and delivers PR on council approval', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relentless-loop-'));
  const ideasPath = path.join(tmp, 'ideas.json');
  const dirs = { state: tmp, logs: tmp, briefs: tmp, tmp, worktrees: tmp };
  const cfg = {
    allowedActor: 'qiezixin-peng',
    notifications: { enabled: false },
    providers: {
      antigravity: { driver: 'agy', label: 'Antigravity', enabled: true, isSubscription: true },
      freellmapi: { driver: 'openai-http', baseUrl: 'http://127.0.0.1:31415/v1', apiKey: 'sk-test', enabled: true, isFreePool: true },
    },
    pipeline: { maxFixRounds: 5, maxReviewRounds: 4 },
  };
  const repoCfg = { repo: 'GeojoL/ArtCooker', defaultBranch: 'main', hasIssues: false };

  try {
    // Scenario 1: Fail twice, pass after pass-2 multi-model diagnosis council, approve via L1 council review
    let devInvocations = 0;
    let diagCalls = 0;
    let verifyPass = 0;
    const ideaOk = {
      id: 'relentless-ok-1',
      repo: 'GeojoL/ArtCooker',
      rawIdea: '支持一键导出列表',
      stage: 'queued',
      timeline: [],
    };
    const prCreatedArgs = [];

    const okRes = await runDevAndCodeReviewRelay({
      config: cfg,
      repoCfg,
      dirs,
      ideaStorePath: ideasPath,
      ideaRecord: ideaOk,
      spec: {
        title: 'feat(export): add batch export',
        problem: 'Missing export',
        proposedSolution: 'Add exporter helper',
        acceptanceCriteria: ['exports JSON'],
      },
      issueType: 'type:feature',
      priority: 'priority:p2',
      setupWorktreeFn: () => ({ wtPath: tmp, branchName: 'ai/idea-relentless', defaultBranch: 'main', isStacked: false }),
      bootstrapWorktreeFn: () => ({ createdJunctions: [], createdVenvDir: null }),
      teardownWorktreeFn: () => {},
      getChangedFilesFn: () => ['src/export.js'],
      verifyWorktreeFn: () => {
        verifyPass += 1;
        if (verifyPass <= 2) {
          return { ok: false, kind: 'tests', summaryText: `FAIL #${verifyPass}: missing edge guard` };
        }
        return { ok: true, kind: 'aeg', summaryText: 'AEG L1 passed', aeg: { riskLevel: 'L1' } };
      },
      failureDiagnosisFn: async () => {
        diagCalls += 1;
        return {
          ok: true,
          diagnoses: [{ family: 'nemotron', model: 'nemotron-3.5-lightning', rootCause: 'Null array input' }],
          summaryText: '### 会诊\n- 根因：Null array input',
        };
      },
      codeReviewCouncilFn: async () => ({
        verdict: 'APPROVE',
        escalateToSubscription: false,
        summary: '双模型跨家族审查通过',
        issues: [],
        participants: [
          { role: '正确性/安全审查', family: 'nemotron', model: 'nemotron-3-ultra-550b' },
          { role: '防飘逸一致性审计', family: 'mistral', model: 'mistral-small-3.2-24b' },
        ],
      }),
      invokeAgentFn: async ({ briefFile }) => {
        devInvocations += 1;
        if (devInvocations === 3) {
          assert.match(fs.readFileSync(briefFile, 'utf8'), /多模型故障联合会诊建议/);
        }
        return { ok: true, conversationId: 'conv-1', response: 'Fixed cleanly', providerLabel: 'Antigravity' };
      },
      runCommandFn: (bin, args) => {
        if (bin === 'gh' && args[0] === 'pr' && args[1] === 'create') {
          prCreatedArgs.push(args);
          return { ok: true, stdout: 'https://github.com/GeojoL/ArtCooker/pull/99\n', stderr: '' };
        }
        if (bin === 'git' && args.includes('diff')) {
          return { ok: true, stdout: `diff-v-${verifyPass}`, stderr: '' };
        }
        return { ok: true, stdout: '', stderr: '' };
      },
      ghJsonFn: () => ({ number: 99, id: 'PR_99' }),
    });

    assert.equal(okRes.ok, true);
    assert.equal(diagCalls, 1);
    assert.equal(devInvocations, 3);
    assert.equal(ideaOk.stage, 'pr_ready');
    assert.equal(ideaOk.prNumber, 99);
    assert.equal(prCreatedArgs[0].includes('--head') && prCreatedArgs[0].includes('ai/idea-relentless'), true);

    // Scenario 2: Stagnation guard stops loop if identical diff + identical error repeats twice consecutively after diagnosis
    let stuckDevCalls = 0;
    const ideaStuck = {
      id: 'relentless-stuck-2',
      repo: 'GeojoL/ArtCooker',
      rawIdea: 'Fix stubborn bug',
      stage: 'queued',
      timeline: [],
    };
    const stuckRes = await runDevAndCodeReviewRelay({
      config: cfg,
      repoCfg,
      dirs,
      ideaStorePath: ideasPath,
      ideaRecord: ideaStuck,
      spec: { title: 'fix: stubborn', problem: 'p', proposedSolution: 's', acceptanceCriteria: [] },
      issueType: 'type:bug',
      priority: 'priority:p1',
      setupWorktreeFn: () => ({ wtPath: tmp, branchName: 'ai/idea-stuck', defaultBranch: 'main', isStacked: false }),
      bootstrapWorktreeFn: () => ({ createdJunctions: [], createdVenvDir: null }),
      teardownWorktreeFn: () => {},
      getChangedFilesFn: () => ['a.js'],
      verifyWorktreeFn: () => ({ ok: false, kind: 'tests', summaryText: 'EXACT_SAME_ERROR' }),
      failureDiagnosisFn: async () => ({
        ok: true,
        diagnoses: [{ family: 'qwen', model: 'qwen2.5-vl-72b', rootCause: 'Try X' }],
        summaryText: 'Try X',
      }),
      invokeAgentFn: async () => {
        stuckDevCalls += 1;
        return { ok: true, conversationId: 'conv-stuck', response: 'No change', providerLabel: 'Antigravity' };
      },
      runCommandFn: (bin, args) => {
        if (bin === 'git' && args.includes('diff')) {
          return { ok: true, stdout: 'UNCHANGED_DIFF', stderr: '' };
        }
        return { ok: true, stdout: '', stderr: '' };
      },
    });

    assert.equal(stuckRes.ok, false);
    assert.equal(ideaStuck.stage, 'blocked');
    assert.match(ideaStuck.blockedReason, /停止无效重试/);
    // Pass 1 dev + fix 1 + fix 2 (diag) + fix 3 => stops on 2nd consecutive identical post-diag fingerprint (before hitting maxFixRounds=5)
    assert.equal(stuckDevCalls < 6, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
