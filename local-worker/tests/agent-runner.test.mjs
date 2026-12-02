import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  DEFAULT_ROLE_ROUTING,
  invokeAgent,
  invokeAgentJsonVerdict,
  isLoopbackHttpUrl,
  maskSecret,
  normalizeProvidersConfig,
  parseClaudeJsonOutput,
  parseCodexJsonlOutput,
  parseOpenCodeOutput,
  probeOpenAiEndpoint,
  resolveRoleProvider,
  sanitizeModelRoutingForUi,
  selectCodeReviewRole,
  selectIssuePlanRole,
} from '../agent-runner.mjs';
import { extractStructuredVerdict } from '../idea-pipeline.mjs';

test('normalizeProvidersConfig keeps backwards compatibility and merges defaults', () => {
  const legacy = normalizeProvidersConfig({ agyBin: 'C:\\agy.exe', defaultEffort: 'max' });
  assert.equal(legacy.activeSubscription, 'antigravity');
  assert.equal(legacy.providers.antigravity.bin, 'C:\\agy.exe');
  assert.equal(legacy.providers.antigravity.effort, 'max');
  assert.equal(legacy.providers.freellmapi.enabled, false);
  assert.equal(legacy.providers.freellmapi.baseUrl, 'http://127.0.0.1:31415/v1');
  assert.deepEqual(legacy.roleRouting, DEFAULT_ROLE_ROUTING);
});

test('resolveRoleProvider enforces critical roles on active subscription and respects free pool toggles', () => {
  const cfg = {
    activeSubscription: 'codex',
    providers: {
      freellmapi: {
        driver: 'openai-http',
        baseUrl: 'http://127.0.0.1:31415/v1',
        model: 'auto:smart',
        enabled: true,
        isFreePool: true,
      },
    },
  };

  assert.equal(resolveRoleProvider(cfg, 'developer').providerId, 'codex');
  assert.equal(resolveRoleProvider(cfg, 'spec_reviewer').providerId, 'codex');
  assert.equal(resolveRoleProvider(cfg, 'code_review_high').providerId, 'codex');
  assert.equal(resolveRoleProvider(cfg, 'branch_router').providerId, 'freellmapi');
  assert.equal(resolveRoleProvider(cfg, 'idea_refiner').providerId, 'freellmapi');
  assert.equal(resolveRoleProvider(cfg, 'code_review_low').providerId, 'freellmapi');
  assert.equal(resolveRoleProvider(cfg, 'issue_plan_p2').providerId, 'freellmapi');
  assert.equal(resolveRoleProvider(cfg, 'ops_triage').providerId, 'freellmapi');

  const blockedRepo = { repo: 'qiezixin-peng/secret', allowFreePool: false };
  const forcedSub = resolveRoleProvider(cfg, 'idea_refiner', blockedRepo);
  assert.equal(forcedSub.providerId, 'codex');
  assert.equal(forcedSub.reason, 'repo_forbids_free_pool');

  const disabledCfg = {
    activeSubscription: 'grok',
    providers: { freellmapi: { driver: 'openai-http', enabled: false, isFreePool: true } },
  };
  const fallbackSub = resolveRoleProvider(disabledCfg, 'idea_refiner');
  assert.equal(fallbackSub.providerId, 'grok');
  assert.equal(fallbackSub.reason, 'free_pool_disabled');
});

test('selectIssuePlanRole and selectCodeReviewRole classify priority, ops alerts, and AEG risk accurately', () => {
  assert.equal(selectIssuePlanRole({ labels: [{ name: 'type:ops' }, { name: 'priority:p1' }] }), 'ops_triage');
  assert.equal(selectIssuePlanRole({ labels: [{ name: 'priority:p0' }] }), 'issue_plan_critical');
  assert.equal(selectIssuePlanRole({ labels: [{ name: 'priority:p2' }] }), 'issue_plan_p2');

  assert.equal(selectCodeReviewRole({ kind: 'aeg', aeg: { riskLevel: 'L1' } }), 'code_review_low');
  assert.equal(selectCodeReviewRole({ kind: 'aeg', aeg: { riskLevel: 'L2' } }), 'code_review_low');
  assert.equal(selectCodeReviewRole({ kind: 'aeg', aeg: { riskLevel: 'L3' } }), 'code_review_high');
  assert.equal(selectCodeReviewRole({ kind: 'commands', aeg: null }), 'code_review_high');
});

test('isLoopbackHttpUrl rejects non-loopback hosts and sanitizeModelRoutingForUi masks API keys', () => {
  assert.equal(isLoopbackHttpUrl('http://127.0.0.1:31415/v1'), true);
  assert.equal(isLoopbackHttpUrl('http://localhost:3001/v1'), true);
  assert.equal(isLoopbackHttpUrl('http://[::1]:31415/v1'), true);
  assert.equal(isLoopbackHttpUrl('https://evil.example.com/v1'), false);
  assert.equal(isLoopbackHttpUrl('http://192.168.1.50:31415/v1'), false);
  assert.equal(isLoopbackHttpUrl('http://user:pass@127.0.0.1:31415/v1'), false);

  const sanitized = sanitizeModelRoutingForUi({
    activeSubscription: 'antigravity',
    providers: {
      freellmapi: {
        driver: 'openai-http',
        baseUrl: 'http://127.0.0.1:31415/v1',
        apiKey: 'freellmapi-secret-abcdef9876',
        enabled: true,
        isFreePool: true,
      },
    },
  });
  assert.equal(sanitized.providers.freellmapi.apiKey, undefined);
  assert.equal(sanitized.providers.freellmapi.hasApiKey, true);
  assert.match(sanitized.providers.freellmapi.apiKeyMasked, /^freellmapi\*\*\*9876$/);
  assert.equal(maskSecret('short'), '*****');
});

test('CLI output parsers handle Codex JSONL, OpenCode NDJSON, and Claude JSON cleanly', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-parsers-'));
  try {
    const outFile = path.join(tmp, 'last.txt');
    fs.writeFileSync(outFile, 'Final response from file', 'utf8');
    const codexParsed = parseCodexJsonlOutput('{"type":"thread.started","thread_id":"th-111"}\n', outFile);
    assert.equal(codexParsed.ok, true);
    assert.equal(codexParsed.conversationId, 'th-111');
    assert.equal(codexParsed.response, 'Final response from file');

    const ocParsed = parseOpenCodeOutput(
      '{"type":"text","sessionID":"oc-22","part":{"text":"Hello "}}\n{"type":"text","sessionID":"oc-22","part":{"text":"Grok"}}\n',
    );
    assert.equal(ocParsed.ok, true);
    assert.equal(ocParsed.conversationId, 'oc-22');
    assert.equal(ocParsed.response, 'Hello Grok');

    const claudeParsed = parseClaudeJsonOutput(
      JSON.stringify({ type: 'result', is_error: false, session_id: 'cl-33', result: 'Done via Claude' }),
    );
    assert.equal(claudeParsed.ok, true);
    assert.equal(claudeParsed.conversationId, 'cl-33');
    assert.equal(claudeParsed.response, 'Done via Claude');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('invokeAgent handles FreeLLMAPI retries, headers, stateless JSON repair, and never silently escalates', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-http-'));
  try {
    const briefFile = path.join(tmp, 'brief.md');
    const diffFile = path.join(tmp, 'diff.txt');
    fs.writeFileSync(briefFile, 'Review this diff carefully and return JSON.', 'utf8');
    fs.writeFileSync(diffFile, '+console.log("version");', 'utf8');

    const cfg = {
      activeSubscription: 'antigravity',
      providers: {
        freellmapi: {
          driver: 'openai-http',
          baseUrl: 'http://127.0.0.1:31415/v1',
          apiKey: 'freellmapi-test-123456',
          model: 'auto:smart',
          enabled: true,
          isFreePool: true,
        },
      },
    };

    let fetchCount = 0;
    let agyCalled = 0;
    const mockFetchRetry = async (url, init) => {
      fetchCount += 1;
      assert.equal(url, 'http://127.0.0.1:31415/v1/chat/completions');
      assert.equal(init.headers.Authorization, 'Bearer freellmapi-test-123456');
      if (fetchCount === 1) {
        return new Response(JSON.stringify({ error: { message: 'rate limited' } }), { status: 429 });
      }
      if (fetchCount === 2) {
        return new Response(
          JSON.stringify({
            model: 'deepseek-v3',
            choices: [{ message: { content: 'Looks clean, I forgot json fence' } }],
          }),
          { status: 200, headers: { 'x-routed-via': 'groq/deepseek-v3' } },
        );
      }
      return new Response(
        JSON.stringify({
          model: 'deepseek-v3',
          choices: [{ message: { content: '```json\n{"verdict":"APPROVE","summary":"OK"}\n```' } }],
        }),
        { status: 200, headers: { 'x-routed-via': 'groq/deepseek-v3' } },
      );
    };

    const verdictResult = await invokeAgentJsonVerdict({
      config: cfg,
      role: 'code_review_low',
      wtPath: tmp,
      dirs: { briefs: tmp },
      briefFile,
      extraContextFiles: [diffFile],
      extractVerdictFn: extractStructuredVerdict,
      invokeAgentFn: (opts) =>
        invokeAgent({
          ...opts,
          fetchFn: mockFetchRetry,
          sleepFn: async () => {},
          invokeAgyFn: () => {
            agyCalled += 1;
            return { ok: true, response: '' };
          },
          runCommandFn: () => ({ ok: true, exitCode: 0, stdout: '', stderr: '' }),
        }),
    });

    assert.equal(fetchCount, 3);
    assert.equal(agyCalled, 0);
    assert.equal(verdictResult.verdict?.verdict, 'APPROVE');
    assert.equal(verdictResult.res.routedModel, 'groq/deepseek-v3');

    const failedRes = await invokeAgent({
      config: cfg,
      role: 'idea_refiner',
      wtPath: tmp,
      briefDir: tmp,
      briefFile,
      fetchFn: async () => new Response('upstream down', { status: 500 }),
      sleepFn: async () => {},
      invokeAgyFn: () => {
        agyCalled += 1;
        return { ok: true, response: 'should never run' };
      },
    });
    assert.equal(failedRes.ok, false);
    assert.equal(agyCalled, 0);

    const probe = await probeOpenAiEndpoint({
      baseUrl: 'http://127.0.0.1:31415/v1',
      apiKey: 'freellmapi-test-123456',
      fetchFn: async () =>
        new Response(JSON.stringify({ data: [{ id: 'auto:smart' }, { id: 'groq/llama-3.3' }] }), { status: 200 }),
    });
    assert.equal(probe.reachable, true);
    assert.equal(probe.modelCount, 2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('invokeAgent dispatches codex and grok (opencode) CLI drivers cleanly when subscribed', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-cli-'));
  try {
    const briefFile = path.join(tmp, 'brief.md');
    fs.writeFileSync(briefFile, 'Implement feature cleanly.', 'utf8');
    const calls = [];

    const codexCfg = {
      activeSubscription: 'codex',
      providers: { codex: { driver: 'codex', bin: 'codex.cmd', model: 'gpt-5-codex', enabled: true } },
    };
    const codexRes = await invokeAgent({
      config: codexCfg,
      role: 'developer',
      wtPath: tmp,
      briefDir: tmp,
      briefFile,
      mode: 'implement',
      runCommandFn: (bin, args) => {
        calls.push({ bin, args });
        const oIdx = args.indexOf('-o');
        if (oIdx >= 0) fs.writeFileSync(args[oIdx + 1], 'Codex finished edits', 'utf8');
        return { ok: true, exitCode: 0, stdout: '{"type":"thread.started","thread_id":"cx-9"}\n', stderr: '' };
      },
    });
    assert.equal(codexRes.ok, true);
    assert.equal(codexRes.providerId, 'codex');
    assert.equal(codexRes.conversationId, 'cx-9');
    assert.ok(calls[0].args.includes('--dangerously-bypass-approvals-and-sandbox'));

    const grokCfg = {
      activeSubscription: 'grok',
      providers: { grok: { driver: 'opencode', bin: 'opencode.exe', model: 'xai/grok-code-fast-1', enabled: true } },
    };
    const grokRes = await invokeAgent({
      config: grokCfg,
      role: 'spec_reviewer',
      wtPath: tmp,
      briefDir: tmp,
      briefFile,
      mode: 'plan',
      runCommandFn: (bin, args) => {
        calls.push({ bin, args });
        return { ok: true, exitCode: 0, stdout: '{"type":"text","sessionID":"oc-88","part":{"text":"Grok approved"}}\n', stderr: '' };
      },
    });
    assert.equal(grokRes.ok, true);
    assert.equal(grokRes.providerId, 'grok');
    assert.equal(grokRes.conversationId, 'oc-88');
    assert.equal(calls[1].args.includes('--auto'), false);
    assert.ok(calls[1].args.includes('xai/grok-code-fast-1'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
