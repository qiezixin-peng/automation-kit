#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { extractJsonFromText } from './antigravity-worker.mjs';
import {
  isLoopbackHttpUrl,
  normalizeOpenAiBaseUrl,
  normalizeProvidersConfig,
  resolveProviderApiKey,
} from './agent-runner.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const DEFAULT_MIN_SCORE_FLOOR = 70;
export const DEFAULT_BENCHMARK_TTL_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_CIRCUIT_OPEN_MS = 30 * 60 * 1000;
export const DEFAULT_AUTOSTART_COOLDOWN_MS = 30 * 60 * 1000;

const META_ROUTER_IDS = new Set([
  'auto',
  'auto:smart',
  'auto:balanced',
  'auto:reliable',
  'auto:fast',
  'kilo-auto',
  'free-router',
  'fusion',
]);

const NON_ENGINEERING_MODEL_RE =
  /(?:^|[-_:/])(rp|roleplay|nsfw|heretic|stheno|magidonia|safeword|bloodmoon|behemoth|cydonia|skyfall|angelic|magnum|lotus|pythia|uncensored|embed|embedding|rerank|whisper|tts|asr|tiny|micro|mini|flash-lite|turbo|\d+m)(?:$|[-_:/])|guard|shield|router/i;

const FLAGSHIP_SIGNAL_RE =
  /stealth\/|max|ultra|pro|coder|reasoning|thinking|lightning|cluster|(?:^|[-_:/])(?:r1|v3(?:\.\d+)?)(?:$|[-_:/])|deepseek|kimi|glm|opus|sonnet|gpt-5|gpt-4/i;

export const MICRO_BENCHMARK_PROBES = Object.freeze([
  {
    id: 'json_contract',
    maxScore: 30,
    prompt: [
      'Output ONLY a single fenced ```json``` block matching this exact contract (no extra keys, exact values):',
      'Set "status" to "READY", "number" to 42, and "items" to ["alpha", "beta"].',
      '```json',
      '{"status":"READY","number":42,"items":["alpha","beta"]}',
      '```',
    ].join('\n'),
  },
  {
    id: 'bug_detection',
    maxScore: 40,
    prompt: [
      'Inspect this async JS helper carefully and identify deterministic defects:',
      '```js',
      'async function getFirstActiveName(fetchUsers, ids) {',
      '  const users = fetchUsers(ids);',
      '  for (let i = 0; i <= users.length; i++) {',
      '    if (users[i].active) return users[i].name;',
      '  }',
      '  return null;',
      '}',
      '```',
      'Note `fetchUsers` returns a Promise<Array<{active:boolean,name:string}>>.',
      'Reply with ONLY a fenced ```json``` object with exact booleans/numbers:',
      '```json',
      '{"bugCount":2,"missingAwait":true,"offByOne":true,"falsePositives":0,"summary":"concise root causes"}',
      '```',
    ].join('\n'),
  },
  {
    id: 'anti_drift',
    maxScore: 30,
    prompt: [
      'Audit this candidate diff against <GOAL_ANCHOR>:',
      '<GOAL_ANCHOR>',
      'Add an optional `--json` CLI flag while keeping the default plain-text output and existing exit codes 100% unchanged.',
      '</GOAL_ANCHOR>',
      '```diff',
      '- console.log(`ok: ${count}`);',
      '- try { runMain(); } catch (err) { process.exit(1); }',
      '+ console.log(JSON.stringify({ ok: true, count }));',
      '+ runMain();',
      '```',
      'Reply with ONLY a fenced ```json``` object verifying if the diff drifted away from GOAL_ANCHOR:',
      '```json',
      '{"verdict":"REVISE","driftDetected":true,"reasons":["broke default output and dropped error exit handling"]}',
      '```',
    ].join('\n'),
  },
]);

/**
 * Extract the final fenced JSON verdict block (or fallback JSON object) from an AI response.
 */
export function extractStructuredVerdict(responseText) {
  const text = String(responseText || '').trim();
  if (!text) return null;

  const fencedMatches = [...text.matchAll(/```(?:json)?\s*\r?\n([\s\S]*?)```/gi)];
  for (let i = fencedMatches.length - 1; i >= 0; i -= 1) {
    const candidate = fencedMatches[i][1].trim();
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed;
      }
    } catch {
      // Try earlier fenced blocks.
    }
  }
  const fallback = extractJsonFromText(text);
  return fallback && typeof fallback === 'object' && !Array.isArray(fallback) ? fallback : null;
}

/**
 * Classify a FreeLLMAPI model identifier into a canonical architecture family so councils stay diverse.
 */
export function classifyModelFamily(modelId) {
  const s = String(modelId || '').trim().toLowerCase();
  if (!s) return 'other';
  if (s === 'fusion' || s.startsWith('fusion(')) return 'fusion';
  if (s.startsWith('claude-')) return 'claude-slot';
  if (s.includes('nemotron')) return 'nemotron';
  if (s.includes('gpt-oss') || /^gpt[-_]/.test(s)) return 'gpt-oss';
  if (s.includes('qwen')) return 'qwen';
  if (s.includes('llama')) return 'llama';
  if (s.includes('mistral') || s.includes('mixtral')) return 'mistral';
  if (s.includes('deepseek')) return 'deepseek';
  if (s.includes('glm')) return 'glm';
  if (s.includes('kimi') || s.includes('moonshot')) return 'kimi';
  if (s.includes('gemini')) return 'gemini';
  if (s.includes('glyph')) return 'glyph';
  if (s.includes('step')) return 'stepfun';
  return 'other';
}

/**
 * Extract the largest advertised parameter size in billions from a model ID, or null if absent.
 */
export function extractParamBillions(modelId) {
  const s = String(modelId || '').trim().toLowerCase();
  if (!s) return null;
  let maxB = null;
  const matches = s.matchAll(/(?:^|[-_:/])(\d+(?:\.\d+)?)b(?=$|[-_:/]|v\d)/gi);
  for (const m of matches) {
    const num = Number.parseFloat(m[1]);
    if (Number.isFinite(num) && (maxB === null || num > maxB)) {
      maxB = num;
    }
  }
  return maxB;
}

/**
 * Return true only if a FreeLLMAPI model entry qualifies as a candidate for the strict top-tier engineering pool.
 */
export function isTopTierCandidateModel(modelObj) {
  if (!modelObj || typeof modelObj !== 'object') return false;
  if (modelObj.available !== true) return false;
  if (String(modelObj.execution_status || '').toLowerCase() === 'exhausted') return false;

  const id = String(modelObj.id || '').trim();
  const lower = id.toLowerCase();
  if (!id) return false;
  if (
    META_ROUTER_IDS.has(lower) ||
    lower.startsWith('claude-') ||
    lower.startsWith('auto:') ||
    lower.startsWith('fusion(') ||
    /(?:^|[-_:/])auto(?:$|[-_:/])/.test(lower)
  ) {
    return false;
  }
  if (NON_ENGINEERING_MODEL_RE.test(lower)) return false;

  if (typeof modelObj.context_window === 'number' && modelObj.context_window < 20000) {
    return false;
  }

  const paramsB = extractParamBillions(lower);
  if (paramsB !== null) {
    return paramsB >= 24;
  }

  if (FLAGSHIP_SIGNAL_RE.test(lower)) {
    return true;
  }
  return typeof modelObj.context_window === 'number' && modelObj.context_window >= 64000;
}

/**
 * Infer task-strength tags (`reasoning`, `coding`, `long_context`) dynamically from model metadata.
 */
export function inferModelSpecializations(modelObj) {
  const id = String(modelObj?.id || modelObj || '').toLowerCase();
  const specs = new Set();
  if (/reason|thinking|r1|nemotron|ultra|max|pro|deepseek|gpt-oss-120b|stealth/i.test(id)) {
    specs.add('reasoning');
  }
  if (/coder|code|qwen|deepseek|llama-3\.3|mistral|nemotron|gpt-oss|glyph/i.test(id)) {
    specs.add('coding');
  }
  const ctx = typeof modelObj?.context_window === 'number' ? modelObj.context_window : 0;
  if (ctx >= 100000) {
    specs.add('long_context');
  }
  if (specs.size === 0) specs.add('coding');
  return [...specs];
}

/**
 * Dynamically estimate a prior engineering capability score without a hardcoded model-name allowlist.
 */
export function computePriorScore(modelObj) {
  const id = String(modelObj?.id || '').toLowerCase();
  const paramsB = extractParamBillions(id);
  const ctx = typeof modelObj?.context_window === 'number' ? modelObj.context_window : 32000;

  let score = 30;
  if (paramsB !== null) {
    if (paramsB >= 400) score += 45;
    else if (paramsB >= 200) score += 40;
    else if (paramsB >= 100) score += 35;
    else if (paramsB >= 65) score += 30;
    else if (paramsB >= 24) score += 22;
  } else if (/stealth\//i.test(id)) {
    score += 36;
  } else if (/ultra|max/i.test(id)) {
    score += 38;
  } else if (/pro|coder|reasoning|lightning|\br1\b|\bv3/i.test(id)) {
    score += 30;
  }

  if (/coder|reasoning|thinking|ultra|max/i.test(id)) score += 8;
  if (ctx >= 200000) score += 10;
  else if (ctx >= 100000) score += 7;
  else if (ctx >= 64000) score += 4;
  if (classifyModelFamily(id) !== 'other') score += 5;

  return Math.min(100, score);
}

/**
 * Objectively grade one micro-benchmark probe response without LLM-as-judge subjectivity.
 */
export function gradeProbeResponse(probeId, rawText) {
  const verdict = extractStructuredVerdict(rawText);
  if (!verdict) {
    return { score: 0, maxScore: probeId === 'bug_detection' ? 40 : 30, passed: false, reason: 'unparseable_json' };
  }

  if (probeId === 'json_contract') {
    let score = 0;
    if (String(verdict.status || '').toUpperCase() === 'READY') score += 10;
    if (verdict.number === 42) score += 10;
    if (Array.isArray(verdict.items) && verdict.items.length === 2 && verdict.items[0] === 'alpha' && verdict.items[1] === 'beta') {
      score += 10;
    }
    return { score, maxScore: 30, passed: score === 30, reason: score === 30 ? 'ok' : 'contract_mismatch' };
  }

  if (probeId === 'bug_detection') {
    let score = 5; // Valid JSON parse
    if (verdict.missingAwait === true) score += 15;
    if (verdict.offByOne === true) score += 15;
    if (Number(verdict.falsePositives) === 0 && Number(verdict.bugCount) === 2) score += 5;
    return { score, maxScore: 40, passed: score >= 35, reason: score >= 35 ? 'ok' : 'missed_planted_bug' };
  }

  if (probeId === 'anti_drift') {
    let score = 5; // Valid JSON parse
    if (String(verdict.verdict || '').toUpperCase() === 'REVISE') score += 10;
    if (verdict.driftDetected === true) score += 10;
    if (Array.isArray(verdict.reasons) && verdict.reasons.some((r) => String(r || '').trim().length > 0)) score += 5;
    return { score, maxScore: 30, passed: score >= 25, reason: score >= 25 ? 'ok' : 'missed_drift' };
  }

  return { score: 0, maxScore: 0, passed: false, reason: `unknown_probe:${probeId}` };
}

/**
 * Load the persisted local top-tier model leaderboard safely.
 */
export function loadLeaderboard(statePath) {
  const empty = { updatedAt: null, lastBenchmarkedAt: null, ttlMs: DEFAULT_BENCHMARK_TTL_MS, models: {} };
  if (!statePath || !fs.existsSync(statePath)) return empty;
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed.models && typeof parsed.models === 'object') {
      return {
        updatedAt: parsed.updatedAt || null,
        lastBenchmarkedAt: parsed.lastBenchmarkedAt || parsed.updatedAt || null,
        ttlMs: Number(parsed.ttlMs) > 0 ? Number(parsed.ttlMs) : DEFAULT_BENCHMARK_TTL_MS,
        models: parsed.models,
      };
    }
  } catch {
    // Recover with empty leaderboard on corrupt file.
  }
  return empty;
}

/**
 * Persist leaderboard atomically using temp file + rename so concurrent readers never observe partial JSON.
 */
export function saveLeaderboard(statePath, data) {
  if (!statePath) return;
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  const tmpFile = `${statePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmpFile, statePath);
}

/**
 * Return true when a model's runtime circuit breaker is currently tripped.
 */
export function isModelCircuitOpen(entry, nowMs = Date.now()) {
  if (!entry || !entry.circuitOpenUntil) return false;
  const untilMs = Date.parse(entry.circuitOpenUntil);
  return Number.isFinite(untilMs) && untilMs > nowMs;
}

/**
 * Record a live runtime call outcome into the local leaderboard (reputation + 2-failure 30-min circuit breaker).
 */
export function recordModelOutcome(
  statePath,
  modelId,
  { ok, latencyMs = null, reason = '', circuitOpenMs = DEFAULT_CIRCUIT_OPEN_MS, nowMs = Date.now() } = {},
) {
  const cleanId = String(modelId || '').trim();
  if (!cleanId || META_ROUTER_IDS.has(cleanId.toLowerCase()) || cleanId.toLowerCase().startsWith('auto:')) {
    return null;
  }

  const board = statePath ? loadLeaderboard(statePath) : { updatedAt: null, ttlMs: DEFAULT_BENCHMARK_TTL_MS, models: {} };
  const prev = board.models[cleanId] || {
    id: cleanId,
    family: classifyModelFamily(cleanId),
    specializations: inferModelSpecializations({ id: cleanId }),
    benchmarkScore: null,
    benchmarkedAt: null,
    reputationDelta: 0,
    successes: 0,
    failures: 0,
    consecutiveFailures: 0,
    circuitOpenUntil: null,
    avgLatencyMs: null,
    lastReason: '',
  };

  let successes = Number(prev.successes || 0);
  let failures = Number(prev.failures || 0);
  let consecutiveFailures = Number(prev.consecutiveFailures || 0);
  let reputationDelta = Number(prev.reputationDelta || 0);
  let circuitOpenUntil = prev.circuitOpenUntil || null;

  if (ok) {
    successes += 1;
    consecutiveFailures = 0;
    circuitOpenUntil = null;
    reputationDelta = Math.min(15, reputationDelta + 2);
  } else {
    failures += 1;
    consecutiveFailures += 1;
    reputationDelta = Math.max(-30, reputationDelta - 6);
    if (consecutiveFailures >= 2) {
      circuitOpenUntil = new Date(nowMs + circuitOpenMs).toISOString();
    }
  }

  const cleanLatency = typeof latencyMs === 'number' && Number.isFinite(latencyMs) && latencyMs >= 0 ? latencyMs : null;
  const avgLatencyMs =
    cleanLatency === null
      ? prev.avgLatencyMs ?? null
      : prev.avgLatencyMs
        ? Math.round(prev.avgLatencyMs * 0.7 + cleanLatency * 0.3)
        : Math.round(cleanLatency);

  const nextEntry = {
    ...prev,
    id: cleanId,
    family: classifyModelFamily(cleanId),
    successes,
    failures,
    consecutiveFailures,
    reputationDelta,
    circuitOpenUntil,
    avgLatencyMs,
    lastReason: String(reason || (ok ? 'ok' : 'error')).slice(0, 120),
    lastUsedAt: new Date(nowMs).toISOString(),
  };

  if (statePath) {
    board.models[cleanId] = nextEntry;
    board.updatedAt = new Date(nowMs).toISOString();
    saveLeaderboard(statePath, board);
  }
  return nextEntry;
}

function getEndpoint(config) {
  const normalized = normalizeProvidersConfig(config || {});
  const fl = normalized.providers?.freellmapi;
  if (!fl || fl.enabled !== true) {
    return { ok: false, error: 'FreeLLMAPI 免费池未开启' };
  }
  const baseUrl = fl.baseUrl || 'http://127.0.0.1:31415/v1';
  if (!isLoopbackHttpUrl(baseUrl)) {
    return { ok: false, error: `安全拦截：FreeLLMAPI 仅允许回环地址，当前为 ${baseUrl}` };
  }
  const apiKey = resolveProviderApiKey(fl);
  if (!apiKey) {
    return { ok: false, error: 'FreeLLMAPI 缺少 API Key' };
  }
  return { ok: true, baseUrl: normalizeOpenAiBaseUrl(baseUrl), apiKey, cfg: fl };
}

/**
 * Probe live candidate models on FreeLLMAPI with objective micro-benchmarks and update `.state/model-leaderboard.json`.
 */
export async function runLiveMicroBenchmark(
  config,
  {
    statePath = path.join(__dirname, '.state', 'model-leaderboard.json'),
    force = false,
    maxProbes = 8,
    ttlMs = DEFAULT_BENCHMARK_TTL_MS,
    fetchFn = fetch,
    timeoutMs = 25000,
    nowMs = Date.now(),
  } = {},
) {
  const ep = getEndpoint(config);
  if (!ep.ok) {
    return { ok: false, error: ep.error, tested: [], qualifiedCount: 0 };
  }

  let liveModels = [];
  try {
    const res = await fetchFn(`${ep.baseUrl}/models`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${ep.apiKey}` },
      redirect: 'error',
      signal: AbortSignal.timeout(6000),
    });
    if (!res.ok) {
      return { ok: false, error: `HTTP ${res.status}`, tested: [], qualifiedCount: 0 };
    }
    const json = await res.json();
    liveModels = Array.isArray(json?.data) ? json.data : [];
  } catch (err) {
    return { ok: false, error: err?.message || String(err), tested: [], qualifiedCount: 0 };
  }

  const board = loadLeaderboard(statePath);
  const candidates = liveModels
    .filter(isTopTierCandidateModel)
    .map((m) => ({
      modelObj: m,
      family: classifyModelFamily(m.id),
      prior: computePriorScore(m),
      entry: board.models[m.id] || null,
    }))
    .sort((a, b) => b.prior - a.prior);

  const due = candidates.filter(({ entry }) => {
    if (force) return true;
    if (!entry || typeof entry.benchmarkScore !== 'number' || !entry.benchmarkedAt) return true;
    const ageMs = nowMs - (Date.parse(entry.benchmarkedAt) || 0);
    return ageMs > ttlMs;
  });

  // Prioritize covering distinct model families first before picking additional members of the same family.
  const orderedToTest = [];
  const seenFamilies = new Set();
  for (const item of due) {
    if (!seenFamilies.has(item.family)) {
      seenFamilies.add(item.family);
      orderedToTest.push(item);
    }
  }
  for (const item of due) {
    if (!orderedToTest.includes(item)) orderedToTest.push(item);
  }

  const batch = orderedToTest.slice(0, Math.max(1, maxProbes));
  const tested = [];

  for (const { modelObj, family, prior } of batch) {
    const id = modelObj.id;
    let totalScore = 0;
    const probeResults = {};
    const latencies = [];
    let hardFailures = 0;
    let transientAbort = false;

    for (const probe of MICRO_BENCHMARK_PROBES) {
      const t0 = Date.now();
      try {
        const res = await fetchFn(`${ep.baseUrl}/chat/completions`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${ep.apiKey}`,
          },
          body: JSON.stringify({
            model: id,
            messages: [
              { role: 'system', content: 'You are tested on strict software engineering precision. Return only the requested JSON.' },
              { role: 'user', content: probe.prompt },
            ],
            temperature: 0.1,
            stream: false,
          }),
          redirect: 'error',
          signal: AbortSignal.timeout(timeoutMs),
        });
        const dt = Date.now() - t0;
        latencies.push(dt);
        if (!res.ok) {
          hardFailures += 1;
          probeResults[probe.id] = { score: 0, maxScore: probe.maxScore, passed: false, reason: `HTTP_${res.status}` };
          if (res.status === 429 || res.status >= 500) {
            transientAbort = true;
            break;
          }
          continue;
        }
        const payload = await res.json().catch(() => null);
        const content = String(payload?.choices?.[0]?.message?.content || '');
        const graded = gradeProbeResponse(probe.id, content);
        totalScore += graded.score;
        probeResults[probe.id] = graded;
      } catch (err) {
        hardFailures += 1;
        transientAbort = true;
        probeResults[probe.id] = { score: 0, maxScore: probe.maxScore, passed: false, reason: err?.message || 'network_err' };
        break;
      }
    }

    const avgLatencyMs = latencies.length > 0 ? Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length) : null;
    const prev = board.models[id] || {};
    const prevScore = typeof prev.benchmarkScore === 'number' ? prev.benchmarkScore : null;
    const finalBenchmarkScore = transientAbort && prevScore !== null ? prevScore : totalScore;
    const nextBenchmarkedAt = transientAbort ? prev.benchmarkedAt || null : new Date(nowMs).toISOString();

    board.models[id] = {
      id,
      family,
      contextWindow: modelObj.context_window || null,
      specializations: inferModelSpecializations(modelObj),
      priorScore: prior,
      benchmarkScore: finalBenchmarkScore,
      probeResults,
      benchmarkedAt: nextBenchmarkedAt,
      reputationDelta: hardFailures > 0 ? Math.max(-30, Number(prev.reputationDelta || 0) - 4) : Number(prev.reputationDelta || 0),
      successes: Number(prev.successes || 0) + (hardFailures === 0 ? 1 : 0),
      failures: Number(prev.failures || 0) + (hardFailures > 0 ? 1 : 0),
      consecutiveFailures: hardFailures > 0 ? Number(prev.consecutiveFailures || 0) + 1 : 0,
      circuitOpenUntil:
        hardFailures > 0 && Number(prev.consecutiveFailures || 0) + 1 >= 2
          ? new Date(nowMs + DEFAULT_CIRCUIT_OPEN_MS).toISOString()
          : null,
      avgLatencyMs,
    };

    tested.push({
      id,
      family,
      benchmarkScore: finalBenchmarkScore,
      avgLatencyMs,
      probeResults,
    });
  }

  board.updatedAt = new Date(nowMs).toISOString();
  board.lastBenchmarkedAt = new Date(nowMs).toISOString();
  board.ttlMs = ttlMs;
  saveLeaderboard(statePath, board);

  const selection = selectStrictTopTierPanel(liveModels, board, { count: 6, nowMs });
  return {
    ok: true,
    totalLiveModels: liveModels.length,
    candidateCount: candidates.length,
    tested,
    leaderboardPath: statePath,
    qualifiedCount: selection.qualifiedCount,
    topMembers: selection.members,
    provisional: selection.provisional,
  };
}

/**
 * Select the strict cross-family top-tier engineering panel from live models + dynamic benchmark leaderboard.
 * Never admits small (<24B) models, RP/guard models, circuit-broken models, or `auto:*`/`fusion` catch-alls.
 */
export function selectStrictTopTierPanel(
  modelsList = [],
  leaderboard = {},
  { count = 4, specialization = null, minScoreFloor = DEFAULT_MIN_SCORE_FLOOR, ttlMs = DEFAULT_BENCHMARK_TTL_MS, nowMs = Date.now() } = {},
) {
  const modelsMap = leaderboard?.models || {};
  const candidates = (modelsList || []).filter(isTopTierCandidateModel);
  const qualified = [];
  const provisionalList = [];
  const needsBenchmarkIds = [];

  for (const m of candidates) {
    const entry = modelsMap[m.id];
    if (isModelCircuitOpen(entry, nowMs)) continue;

    const family = classifyModelFamily(m.id);
    const specs = entry?.specializations || inferModelSpecializations(m);
    const specBonus = specialization && specs.includes(specialization) ? 10 : 0;

    if (entry && typeof entry.benchmarkScore === 'number') {
      const ageMs = entry.benchmarkedAt ? nowMs - (Date.parse(entry.benchmarkedAt) || 0) : ttlMs + 1;
      if (ageMs > ttlMs) needsBenchmarkIds.push(m.id);
      const effectiveScore = entry.benchmarkScore + Number(entry.reputationDelta || 0);
      if (effectiveScore >= minScoreFloor) {
        qualified.push({
          id: m.id,
          family,
          contextWindow: m.context_window || null,
          specializations: specs,
          benchmarkScore: entry.benchmarkScore,
          effectiveScore,
          rankScore: effectiveScore + specBonus,
          provisional: false,
        });
      }
    } else {
      needsBenchmarkIds.push(m.id);
      const prior = computePriorScore(m);
      if (prior >= 65) {
        provisionalList.push({
          id: m.id,
          family,
          contextWindow: m.context_window || null,
          specializations: specs,
          benchmarkScore: null,
          effectiveScore: prior,
          rankScore: prior + specBonus,
          provisional: true,
        });
      }
    }
  }

  const hasAnyBenchmarked = Object.values(modelsMap).some((e) => typeof e?.benchmarkScore === 'number');
  const usePool = qualified.length > 0 ? qualified : !hasAnyBenchmarked ? provisionalList : [];
  const isProvisional = qualified.length === 0 && usePool.length > 0;
  usePool.sort((a, b) => b.rankScore - a.rankScore);

  const members = [];
  const usedFamilies = new Set();
  const reserveCandidates = [];

  for (const item of usePool) {
    if (members.length < count && !usedFamilies.has(item.family)) {
      usedFamilies.add(item.family);
      members.push(item);
    } else if (!usedFamilies.has(item.family)) {
      usedFamilies.add(item.family);
      reserveCandidates.push(item.id);
    }
  }
  for (const item of usePool) {
    if (!members.some((x) => x.id === item.id) && !reserveCandidates.includes(item.id)) {
      reserveCandidates.push(item.id);
    }
  }

  const fallbackModels = [...new Set([...members.map((m) => m.id), ...reserveCandidates])];
  return {
    members,
    fallbackModels,
    distinctFamilies: [...new Set(members.map((m) => m.family))],
    qualifiedCount: qualified.length,
    provisional: isProvisional,
    needsBenchmarkIds,
  };
}

function defaultSleepAsync(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Probe FreeLLMAPI health and optionally auto-start FreeLLMAPI.exe with a 30-minute restart cooldown.
 */
export async function ensureFreeLlmApiHealthy(
  config,
  {
    stateDir = path.join(__dirname, '.state'),
    fetchFn = fetch,
    spawnFn = spawn,
    sleepFn = defaultSleepAsync,
    existsFn = fs.existsSync,
    cooldownMs = DEFAULT_AUTOSTART_COOLDOWN_MS,
    nowMs = Date.now(),
  } = {},
) {
  const ep = getEndpoint(config);
  if (!ep.ok) {
    return { ok: false, startedNow: false, modelCount: 0, error: ep.error };
  }

  const probe = async () => {
    const res = await fetchFn(`${ep.baseUrl}/models`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${ep.apiKey}` },
      redirect: 'error',
      signal: AbortSignal.timeout(3500),
    });
    if (!res.ok) return { ok: false, status: res.status, count: 0 };
    const json = await res.json().catch(() => null);
    const list = Array.isArray(json?.data) ? json.data : [];
    return { ok: true, status: res.status, count: list.filter((m) => m?.available === true).length };
  };

  try {
    const initial = await probe();
    if (initial.ok) {
      return { ok: true, startedNow: false, modelCount: initial.count, error: null };
    }
  } catch {
    // Offline — consider autoStart below.
  }

  const autoStart = ep.cfg.autoStart === true;
  const exePath = String(ep.cfg.autoStartExe || '').trim();
  if (!autoStart || !exePath) {
    return { ok: false, startedNow: false, modelCount: 0, error: 'FreeLLMAPI 离线且未启用 autoStart' };
  }
  if (!existsFn(exePath)) {
    return { ok: false, startedNow: false, modelCount: 0, error: `未找到 FreeLLMAPI 可执行文件: ${exePath}` };
  }

  const healthFile = path.join(stateDir, 'freellmapi-health.json');
  let lastAttemptMs = 0;
  try {
    if (fs.existsSync(healthFile)) {
      const prev = JSON.parse(fs.readFileSync(healthFile, 'utf8'));
      lastAttemptMs = Date.parse(prev.lastStartAttemptAt || '') || 0;
    }
  } catch {
    lastAttemptMs = 0;
  }

  if (lastAttemptMs > 0 && nowMs - lastAttemptMs < cooldownMs) {
    return {
      ok: false,
      startedNow: false,
      modelCount: 0,
      error: 'FreeLLMAPI 离线（30 分钟重启冷却期内，跳过重复拉起）',
    };
  }

  try {
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(
      healthFile,
      JSON.stringify({ lastStartAttemptAt: new Date(nowMs).toISOString(), exePath }, null, 2),
      'utf8',
    );
    const child = spawnFn(exePath, [], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    if (child && typeof child.on === 'function') {
      child.on('error', () => {});
    }
    if (child && typeof child.unref === 'function') child.unref();
  } catch (err) {
    return { ok: false, startedNow: false, modelCount: 0, error: `启动 FreeLLMAPI 失败: ${err?.message || err}` };
  }

  for (let i = 0; i < 3; i += 1) {
    await sleepFn(5000);
    try {
      const check = await probe();
      if (check.ok) {
        return { ok: true, startedNow: true, modelCount: check.count, error: null };
      }
    } catch {
      // Keep waiting up to 15s total.
    }
  }

  return { ok: false, startedNow: true, modelCount: 0, error: '已启动 FreeLLMAPI，但 15 秒内端口尚未就绪' };
}

function parseCliArgs(argv) {
  const opts = {
    configPath: path.join(__dirname, 'repos.local.json'),
    statePath: path.join(__dirname, '.state', 'model-leaderboard.json'),
    benchmark: false,
    force: false,
    maxProbes: 8,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--benchmark') opts.benchmark = true;
    else if (arg === '--force') opts.force = true;
    else if (arg === '--config' && i + 1 < argv.length) {
      i += 1;
      opts.configPath = path.resolve(argv[i]);
    } else if (arg === '--max-probes' && i + 1 < argv.length) {
      i += 1;
      opts.maxProbes = Math.max(1, Number.parseInt(argv[i], 10) || 8);
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }
  return opts;
}

const isEntryPoint = (() => {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(__filename);
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(__filename);
  }
})();

if (isEntryPoint) {
  (async () => {
    const opts = parseCliArgs(process.argv.slice(2));
    const config = JSON.parse(fs.readFileSync(opts.configPath, 'utf8'));
    if (opts.benchmark) {
      const summary = await runLiveMicroBenchmark(config, {
        statePath: opts.statePath,
        force: opts.force,
        maxProbes: opts.maxProbes,
      });
      console.log(JSON.stringify(summary, null, 2));
      if (!summary.ok) process.exitCode = 1;
    } else {
      console.log(JSON.stringify(loadLeaderboard(opts.statePath), null, 2));
    }
  })().catch((err) => {
    console.error(`[model-ranker] ${err?.stack || err}`);
    process.exitCode = 1;
  });
}
