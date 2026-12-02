/**
 * Typed local API client wrapping all GET/POST dashboard endpoints with CSRF headers.
 */

function getCsrfToken() {
  return window.__DASHBOARD_BOOTSTRAP__?.csrfToken || '';
}

async function requestJson(url, options = {}) {
  const res = await fetch(url, options);
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (!res.ok) {
    throw new Error(data?.error || `HTTP ${res.status}`);
  }
  return data;
}

export function postJson(endpoint, body = {}) {
  return requestJson(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Dashboard-Token': getCsrfToken(),
    },
    body: JSON.stringify(body),
  });
}

export function fetchOverview(forceRefresh = false) {
  return requestJson(`/api/overview${forceRefresh ? '?refresh=1' : ''}`);
}

export function fetchActionsStatus() {
  return requestJson('/api/actions/status');
}

export function fetchBranchDetail(repo, branch) {
  const q = new URLSearchParams({ repo, branch }).toString();
  return requestJson(`/api/branch-detail?${q}`);
}

export function fetchRepoDetail(repo) {
  const q = new URLSearchParams({ repo }).toString();
  return requestJson(`/api/repo-detail?${q}`);
}

export function syncGitHubRepos() {
  return postJson('/api/repos/sync', {});
}

export function previewIdeaRoute({ repo, idea }) {
  return postJson('/api/ideas/route-preview', { repo, idea });
}

export function submitIdeaRequest({ repo, idea, branchMode = 'auto', targetBranch = null }) {
  return postJson('/api/ideas', {
    repo,
    idea,
    requireExplicitRepo: true,
    branchMode,
    targetBranch,
  });
}

export function replyToIdea(ideaId, { reply = '', branchMode = null, targetBranch = null } = {}) {
  const payload = { reply };
  if (branchMode) payload.branchMode = branchMode;
  if (targetBranch) payload.targetBranch = targetBranch;
  return postJson(`/api/ideas/${encodeURIComponent(ideaId)}/reply`, payload);
}

export function probeFreeLlmApi({ baseUrl, apiKey }) {
  return postJson('/api/settings/test-freellmapi', { baseUrl, apiKey });
}

export function saveModelSettings(payload) {
  return postJson('/api/settings/models', payload);
}

export function runWorkerNow() {
  return postJson('/api/actions/run-worker', { mode: 'all', continuous: true, maxIssues: 3, dryRun: false });
}

export function syncCloudBoard() {
  return postJson('/api/actions/sync-board', {});
}
