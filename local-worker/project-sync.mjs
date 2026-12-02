#!/usr/bin/env node
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { runCommand } from './antigravity-worker.mjs';
import { inspectLocalBranchDiff, listUnmergedLocalRemoteBranches } from './branch-intelligence.mjs';
import { discoverAllRepos } from './repo-discovery.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const DESIRED_STATUS_OPTIONS = [
  { name: 'Todo', color: 'GRAY', description: '在此输入想法（#仓库 或 [仓库名]），后台自动认领' },
  { name: 'In Progress', color: 'BLUE', description: '多模型自动研发 / T3 Code 进行中' },
  { name: 'Waiting Review', color: 'PURPLE', description: '已提 PR，等待人工 Review 与合并' },
  { name: 'Blocked', color: 'RED', description: '受阻等待人工决策（回复后自动继续）' },
  { name: 'Done', color: 'GREEN', description: '已完成并关闭 / 合并' },
];

const PRIORITY_LABEL_MAP = new Map([
  ['priority:p0', 'P0-紧急'],
  ['priority:p1', 'P1-高'],
  ['priority:p2', 'P2-常规'],
]);

const SYNC_BRANCH_MARKER_RE = /<!--\s*sync-branch:([^:\s>]+):([^\s>]+)\s*-->/;
const ACTIVE_BRANCH_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

function normalizeLabelSet(labels = []) {
  const set = new Set();
  for (const lbl of labels || []) {
    const name = typeof lbl === 'string' ? lbl : lbl?.name;
    if (name) set.add(name);
  }
  return set;
}

/**
 * Derive GitHub Project Status column name from Issue/PR state and labels.
 */
export function deriveProjectStatus({ state, labels = [], isPullRequest = false, isDraft = false, merged = false } = {}) {
  const stateUpper = String(state || '').toUpperCase();
  if (merged || stateUpper === 'CLOSED' || stateUpper === 'MERGED') {
    return 'Done';
  }
  const labelSet = normalizeLabelSet(labels);
  if (labelSet.has('status:blocked')) {
    return 'Blocked';
  }
  if (labelSet.has('status:in-progress')) {
    return 'In Progress';
  }
  if (labelSet.has('status:waiting-review') || (isPullRequest && !isDraft)) {
    return 'Waiting Review';
  }
  return 'Todo';
}

/**
 * Derive Project `优先级` option from GitHub priority labels.
 */
export function deriveProjectPriority(labels = []) {
  const labelSet = normalizeLabelSet(labels);
  for (const [labelName, optionName] of PRIORITY_LABEL_MAP.entries()) {
    if (labelSet.has(labelName)) {
      return optionName;
    }
  }
  return null;
}

/**
 * Derive Project `阶段` option from repo configuration.
 */
export function deriveProjectStage(repoCfg) {
  return repoCfg?.stage === 'dev' ? '开发中' : '维护中';
}

/**
 * Return false for low-priority Dependabot PRs so the main Kanban stays focused.
 */
export function shouldSyncPrToBoard(pr) {
  const login = String(pr?.user?.login || pr?.author?.login || '').toLowerCase();
  if (!login.includes('dependabot')) {
    return true;
  }
  const labelSet = normalizeLabelSet(pr?.labels);
  return labelSet.has('priority:p0') || labelSet.has('priority:p1');
}

const TRANSIENT_NETWORK_RE =
  /connectex|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|TLS handshake timeout|i\/o timeout|\bEOF\b|unexpected EOF|connection reset|stream error|HTTP 50[234]|502 Bad Gateway|503 Service Unavailable|504 Gateway Timeout/i;

/**
 * Return true when an error looks like a transient TCP/proxy/5xx failure worth retrying.
 */
export function isTransientNetworkError(err) {
  const msg = String(err?.message || err || '');
  return TRANSIENT_NETWORK_RE.test(msg);
}

function syncSleep(ms) {
  const delay = Math.max(0, Math.trunc(Number(ms) || 0));
  if (delay <= 0) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
}

/**
 * Execute a GitHub GraphQL request with bounded retry on transient network/5xx errors.
 */
export function runGraphql(
  query,
  variables = {},
  { maxAttempts = 3, retryDelayMs = 1500, runCommandFn = runCommand, sleepFn = syncSleep } = {},
) {
  const attempts = Math.max(1, Number(maxAttempts) || 1);
  let res = null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      res = runCommandFn('gh', ['api', 'graphql', '--input', '-'], {
        input: JSON.stringify({ query, variables }),
        timeoutMs: 60000,
      });
      break;
    } catch (err) {
      if (attempt < attempts && isTransientNetworkError(err)) {
        sleepFn(retryDelayMs * attempt);
        continue;
      }
      throw err;
    }
  }
  const parsed = JSON.parse(res?.stdout || '{}');
  if (Array.isArray(parsed.errors) && parsed.errors.length > 0) {
    throw new Error(`GitHub GraphQL error: ${parsed.errors.map((e) => e.message).join('; ')}`);
  }
  return parsed.data;
}

function ghApiJsonAsync(endpoint, { timeoutMs = 20000 } = {}) {
  return new Promise((resolve) => {
    execFile(
      'gh',
      ['api', '--paginate', '--slurp', endpoint],
      { timeout: timeoutMs, windowsHide: true, encoding: 'utf8', maxBuffer: 25 * 1024 * 1024 },
      (err, stdout) => {
        if (err) {
          resolve([]);
          return;
        }
        try {
          const parsed = JSON.parse(stdout || '[]');
          resolve(Array.isArray(parsed) ? parsed.flat() : []);
        } catch {
          resolve([]);
        }
      },
    );
  });
}

async function mapConcurrent(items, limit, fn) {
  const results = new Array(items.length);
  let cursor = 0;
  async function worker() {
    while (cursor < items.length) {
      const idx = cursor;
      cursor += 1;
      results[idx] = await fn(items[idx], idx);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, Math.max(items.length, 1)) }, worker));
  return results;
}

/**
 * Load Project v2 metadata, fields, views, Draft Issues, Issues, and PRs cleanly with pagination.
 */
export function loadProjectMetadata(owner, number, { runGraphqlFn = runGraphql } = {}) {
  const query = `query($owner: String!, $number: Int!, $cursor: String) {
    user(login: $owner) {
      projectV2(number: $number) {
        id
        title
        url
        fields(first: 30) {
          nodes {
            ... on ProjectV2Field { id name dataType }
            ... on ProjectV2SingleSelectField {
              id
              name
              options { id name color description }
            }
          }
        }
        views(first: 20) {
          nodes { id name number layout }
        }
        items(first: 100, after: $cursor) {
          pageInfo { hasNextPage endCursor }
          nodes {
            id
            type
            isArchived
            updatedAt
            creator { login }
            statusVal: fieldValueByName(name: "Status") {
              ... on ProjectV2ItemFieldSingleSelectValue { name optionId }
            }
            stageVal: fieldValueByName(name: "阶段") {
              ... on ProjectV2ItemFieldSingleSelectValue { name optionId }
            }
            priorityVal: fieldValueByName(name: "优先级") {
              ... on ProjectV2ItemFieldSingleSelectValue { name optionId }
            }
            content {
              ... on DraftIssue {
                id
                title
                body
                updatedAt
                creator { login }
              }
              ... on Issue {
                id
                number
                title
                body
                url
                state
                author { login }
                labels(first: 20) { nodes { name } }
                repository { nameWithOwner }
              }
              ... on PullRequest {
                id
                number
                title
                url
                state
                merged
                isDraft
                headRefName
                labels(first: 10) { nodes { name } }
                repository { nameWithOwner }
              }
            }
          }
        }
      }
    }
  }`;

  let meta = null;
  const allItems = [];
  let cursor = null;

  do {
    const data = runGraphqlFn(query, { owner, number, cursor });
    const proj = data?.user?.projectV2;
    if (!proj) {
      throw new Error(`GitHub Project #${number} not found for user ${owner}`);
    }
    if (!meta) {
      meta = {
        id: proj.id,
        title: proj.title,
        url: proj.url,
        fieldsByName: new Map(),
        views: proj.views?.nodes || [],
      };
      for (const f of proj.fields?.nodes || []) {
        if (!f?.name) continue;
        const optionsByName = new Map();
        for (const opt of f.options || []) {
          optionsByName.set(opt.name, opt);
        }
        meta.fieldsByName.set(f.name, { id: f.id, name: f.name, options: f.options || [], optionsByName });
      }
    }
    for (const node of proj.items?.nodes || []) {
      const content = node.content || {};
      const itemType = node.type || (content.url && content.headRefName !== undefined ? 'PULL_REQUEST' : content.number ? 'ISSUE' : 'DRAFT_ISSUE');
      allItems.push({
        id: node.id,
        itemType,
        isArchived: Boolean(node.isArchived),
        updatedAt: content.updatedAt || node.updatedAt || '',
        creatorLogin: content.creator?.login || node.creator?.login || '',
        authorLogin: itemType === 'ISSUE' ? content.author?.login || '' : content.creator?.login || node.creator?.login || '',
        currentStatus: node.statusVal?.name || null,
        currentStage: node.stageVal?.name || null,
        currentPriority: node.priorityVal?.name || null,
        contentId: content.id || null,
        draftIssueId: itemType === 'DRAFT_ISSUE' ? content.id || null : null,
        number: content.number || null,
        title: content.title || '',
        body: content.body || '',
        url: content.url || '',
        repo: content.repository?.nameWithOwner || '',
        state: content.state || null,
        merged: Boolean(content.merged),
        isDraft: Boolean(content.isDraft),
        headRefName: content.headRefName || null,
        labels: (content.labels?.nodes || []).map((n) => n?.name).filter(Boolean),
      });
    }
    cursor = proj.items?.pageInfo?.hasNextPage ? proj.items.pageInfo.endCursor : null;
  } while (cursor);

  const itemsByContentId = new Map();
  for (const item of allItems) {
    if (item.contentId) itemsByContentId.set(item.contentId, item);
  }
  return { ...meta, items: allItems, itemsByContentId };
}

/**
 * Ensure Project #1 has the 5 AI-pipeline Status columns plus Board and Table views.
 */
export function ensureProjectSetup(owner, number, { runGraphqlFn = runGraphql } = {}) {
  let meta = loadProjectMetadata(owner, number, { runGraphqlFn });
  const statusField = meta.fieldsByName.get('Status');
  if (!statusField) {
    throw new Error(`Project #${number} is missing the Status single-select field`);
  }

  const desiredNames = new Set(DESIRED_STATUS_OPTIONS.map((o) => o.name));
  const preservedCustom = (statusField.options || [])
    .filter((o) => o?.name && !desiredNames.has(o.name))
    .map((o) => ({
      id: o.id,
      name: o.name,
      color: o.color || 'GRAY',
      description: o.description || '',
    }));

  const nextOptions = [
    ...DESIRED_STATUS_OPTIONS.map((spec) => {
      const existing = statusField.optionsByName.get(spec.name);
      const input = {
        name: spec.name,
        color: spec.color,
        description: spec.description,
      };
      if (existing?.id) {
        input.id = existing.id;
      }
      return input;
    }),
    ...preservedCustom,
  ];

  const needsStatusUpdate =
    statusField.options.length !== nextOptions.length ||
    nextOptions.some((opt, idx) => {
      const cur = statusField.options[idx];
      return !cur || cur.name !== opt.name || cur.color !== opt.color || (cur.description || '') !== opt.description;
    });

  if (needsStatusUpdate) {
    runGraphqlFn(
      `mutation($input: UpdateProjectV2FieldInput!) {
        updateProjectV2Field(input: $input) {
          projectV2Field { ... on ProjectV2SingleSelectField { id name options { id name color } } }
        }
      }`,
      {
        input: {
          fieldId: statusField.id,
          singleSelectOptions: nextOptions,
        },
      },
    );
  }

  const view1 = meta.views.find((v) => v.number === 1) || meta.views[0];
  if (view1 && (view1.layout !== 'BOARD_LAYOUT' || view1.name !== '研发与运维看板')) {
    runGraphqlFn(
      `mutation($input: UpdateProjectV2ViewInput!) {
        updateProjectV2View(input: $input) {
          projectV2View { id name number layout }
        }
      }`,
      {
        input: {
          viewId: view1.id,
          name: '研发与运维看板',
          layout: 'BOARD_LAYOUT',
        },
      },
    );
  }

  meta = loadProjectMetadata(owner, number, { runGraphqlFn });
  const hasTable = meta.views.some((v) => v.layout === 'TABLE_LAYOUT');
  if (!hasTable) {
    runGraphqlFn(
      `mutation($input: CreateProjectV2ViewInput!) {
        createProjectV2View(input: $input) {
          projectV2View { id name number layout }
        }
      }`,
      {
        input: {
          projectId: meta.id,
          name: '全量明细表',
          layout: 'TABLE_LAYOUT',
        },
      },
    );
    meta = loadProjectMetadata(owner, number, { runGraphqlFn });
  }
  return meta;
}

function setSingleSelectValue(projectId, itemId, fieldObj, optionName, runGraphqlFn = runGraphql) {
  if (!fieldObj || !optionName) return;
  const opt = fieldObj.optionsByName.get(optionName);
  if (!opt) return;
  runGraphqlFn(
    `mutation($input: UpdateProjectV2ItemFieldValueInput!) {
      updateProjectV2ItemFieldValue(input: $input) {
        projectV2Item { id }
      }
    }`,
    {
      input: {
        projectId,
        itemId,
        fieldId: fieldObj.id,
        value: { singleSelectOptionId: opt.id },
      },
    },
  );
}

/**
 * Set Status, Stage (`阶段`), and Priority (`优先级`) single-select values on a Project #1 item.
 */
export function setProjectItemFields({
  projectMeta,
  itemId,
  statusName = null,
  stageName = null,
  priorityName = null,
  runGraphqlFn = runGraphql,
}) {
  if (!projectMeta || !itemId) return;
  if (statusName) {
    setSingleSelectValue(projectMeta.id, itemId, projectMeta.fieldsByName.get('Status'), statusName, runGraphqlFn);
  }
  if (stageName) {
    setSingleSelectValue(projectMeta.id, itemId, projectMeta.fieldsByName.get('阶段'), stageName, runGraphqlFn);
  }
  if (priorityName) {
    setSingleSelectValue(projectMeta.id, itemId, projectMeta.fieldsByName.get('优先级'), priorityName, runGraphqlFn);
  }
}

/**
 * Create a new Draft Issue directly inside GitHub Project v2 and set its Status/Stage/Priority fields.
 */
export function addProjectDraftIssue({
  projectMeta,
  title,
  body = '',
  statusName = 'In Progress',
  stageName = '开发中',
  priorityName = null,
  runGraphqlFn = runGraphql,
}) {
  if (!projectMeta) return null;
  const res = runGraphqlFn(
    `mutation($input: AddProjectV2DraftIssueInput!) {
      addProjectV2DraftIssue(input: $input) {
        projectItem {
          id
          content {
            ... on DraftIssue { id title body }
          }
        }
      }
    }`,
    {
      input: {
        projectId: projectMeta.id,
        title: String(title || 'Untitled').slice(0, 200),
        body: String(body || ''),
      },
    },
  );
  const item = res?.addProjectV2DraftIssue?.projectItem;
  if (!item?.id) return null;

  setProjectItemFields({
    projectMeta,
    itemId: item.id,
    statusName,
    stageName,
    priorityName,
    runGraphqlFn,
  });
  return {
    itemId: item.id,
    draftIssueId: item.content?.id || null,
  };
}

/**
 * Update a Draft Issue's title/body and/or Project item fields cleanly.
 */
export function updateProjectDraftIssue({
  projectMeta,
  itemId,
  draftIssueId = null,
  title = undefined,
  body = undefined,
  statusName = null,
  stageName = null,
  priorityName = null,
  runGraphqlFn = runGraphql,
}) {
  if (!projectMeta || !itemId) return false;
  if (draftIssueId && (title !== undefined || body !== undefined)) {
    const input = { draftIssueId };
    if (title !== undefined) input.title = String(title).slice(0, 200);
    if (body !== undefined) input.body = String(body);
    runGraphqlFn(
      `mutation($input: UpdateProjectV2DraftIssueInput!) {
        updateProjectV2DraftIssue(input: $input) {
          draftIssue { id title body }
        }
      }`,
      { input },
    );
  }

  setProjectItemFields({
    projectMeta,
    itemId,
    statusName,
    stageName,
    priorityName,
    runGraphqlFn,
  });
  return true;
}

/**
 * Convert a Project #1 Draft Issue in place into a real repository Issue.
 */
export function convertDraftItemToRepoIssue({
  projectMeta,
  itemId,
  repoSlug,
  runGraphqlFn = runGraphql,
  runCommandFn = runCommand,
}) {
  if (!projectMeta || !itemId || !repoSlug) {
    throw new Error('convertDraftItemToRepoIssue requires projectMeta, itemId, and repoSlug');
  }
  const repositoryId = runCommandFn('gh', ['api', `repos/${repoSlug}`, '--jq', '.node_id'], {
    timeoutMs: 30000,
  }).stdout.trim();
  if (!repositoryId) {
    throw new Error(`Could not resolve GitHub node_id for ${repoSlug}`);
  }

  const res = runGraphqlFn(
    `mutation($input: ConvertProjectV2DraftIssueItemToIssueInput!) {
      convertProjectV2DraftIssueItemToIssue(input: $input) {
        item {
          id
          content {
            ... on Issue {
              id
              number
              url
              title
              state
              repository { nameWithOwner }
            }
          }
        }
      }
    }`,
    {
      input: { itemId, repositoryId },
    },
  );
  const item = res?.convertProjectV2DraftIssueItemToIssue?.item;
  const issue = item?.content || {};
  return {
    itemId: item?.id || itemId,
    issueId: issue.id || null,
    number: issue.number || null,
    url: issue.url || '',
    title: issue.title || '',
    repo: issue.repository?.nameWithOwner || repoSlug,
  };
}

/**
 * Archive an obsolete Draft/Item on Project v2 so the board stays clutter-free.
 */
export function archiveProjectItem({ projectMeta, itemId, runGraphqlFn = runGraphql }) {
  if (!projectMeta || !itemId) return false;
  runGraphqlFn(
    `mutation($input: ArchiveProjectV2ItemInput!) {
      archiveProjectV2Item(input: $input) {
        projectV2Item { id }
      }
    }`,
    {
      input: {
        projectId: projectMeta.id,
        itemId,
      },
    },
  );
  return true;
}

/**
 * Unarchive a Project v2 item cleanly when an associated workstream or thread becomes active again.
 */
export function unarchiveProjectItem({ projectMeta, itemId, runGraphqlFn = runGraphql }) {
  if (!projectMeta || !itemId) return false;
  runGraphqlFn(
    `mutation($input: UnarchiveProjectV2ItemInput!) {
      unarchiveProjectV2Item(input: $input) {
        projectV2Item { id }
      }
    }`,
    {
      input: {
        projectId: projectMeta.id,
        itemId,
      },
    },
  );
  return true;
}

/**
 * Add or update a GitHub Issue/PR in Project v2 with Status, 阶段, and 优先级.
 */
export function syncItemToProject({ projectMeta, contentNodeId, statusName, stageName, priorityName, runGraphqlFn = runGraphql }) {
  if (!projectMeta || !contentNodeId) return null;
  const existing = projectMeta.itemsByContentId?.get(contentNodeId);
  if (
    existing &&
    existing.currentStatus === statusName &&
    (!stageName || existing.currentStage === stageName) &&
    (!priorityName || existing.currentPriority === priorityName)
  ) {
    return existing.id;
  }

  let itemId = existing?.id || null;
  if (!itemId) {
    const added = runGraphqlFn(
      `mutation($input: AddProjectV2ItemByIdInput!) {
        addProjectV2ItemById(input: $input) {
          item { id }
        }
      }`,
      {
        input: {
          projectId: projectMeta.id,
          contentId: contentNodeId,
        },
      },
    );
    itemId = added?.addProjectV2ItemById?.item?.id || null;
  }
  if (!itemId) return null;

  setProjectItemFields({
    projectMeta,
    itemId,
    statusName,
    stageName,
    priorityName,
    runGraphqlFn,
  });
  return itemId;
}

/**
 * Sync all open user Issues, non-Dependabot PRs, active local dev branches, and closed Project items
 * across all accessible repositories onto GitHub Project #1.
 */
export async function syncAllReposToProject(
  config,
  { setupBoard = false, discoverReposFn = null, runGraphqlFn = runGraphql, nowMs = Date.now() } = {},
) {
  const owner = config.project?.owner || config.allowedActor || 'qiezixin-peng';
  const allowedActor = String(config.allowedActor || owner || 'qiezixin-peng').trim().toLowerCase();
  const number = Number(config.project?.number ?? 1);

  if (setupBoard) {
    ensureProjectSetup(owner, number, { runGraphqlFn });
  }
  const projectMeta = loadProjectMetadata(owner, number, { runGraphqlFn });
  const discovery = discoverReposFn
    ? await discoverReposFn(config)
    : await discoverAllRepos(config, { baseDir: __dirname, forceRefresh: true });
  const reposList = (discovery?.repos || config.repos || []).filter((r) => r.projectSync !== false);

  const reposToFetch = reposList.filter((r) => (r.openIssuesHint || 0) > 0 || r.autoDiscovered === false);
  const fetchedPerRepo = await mapConcurrent(reposToFetch, 8, async (repoCfg) => {
    const [issuesRaw, prsRaw] = await Promise.all([
      repoCfg.hasIssues !== false ? ghApiJsonAsync(`repos/${repoCfg.repo}/issues?state=open&per_page=50`) : Promise.resolve([]),
      ghApiJsonAsync(`repos/${repoCfg.repo}/pulls?state=open&per_page=50`),
    ]);
    return { repoCfg, issuesRaw, prsRaw };
  });

  let syncedCount = 0;
  let skippedDependabotPrs = 0;
  let closedUpdatedCount = 0;
  let branchCardsSynced = 0;
  let branchCardsArchived = 0;

  const activeContentIds = new Set();
  const openPrBranchesByRepo = new Map();

  for (const { repoCfg, issuesRaw, prsRaw } of fetchedPerRepo) {
    const stageName = deriveProjectStage(repoCfg);
    const prBranchSet = new Set();

    for (const pr of prsRaw) {
      if (!pr || !pr.node_id) continue;
      if (pr.head?.ref) prBranchSet.add(pr.head.ref);
      if (!shouldSyncPrToBoard(pr)) {
        skippedDependabotPrs += 1;
        continue;
      }
      activeContentIds.add(pr.node_id);
      const statusName = deriveProjectStatus({
        state: pr.state,
        labels: pr.labels,
        isPullRequest: true,
        isDraft: Boolean(pr.draft),
      });
      const priorityName = deriveProjectPriority(pr.labels);
      syncItemToProject({ projectMeta, contentNodeId: pr.node_id, statusName, stageName, priorityName, runGraphqlFn });
      syncedCount += 1;
    }
    openPrBranchesByRepo.set(repoCfg.repo.toLowerCase(), prBranchSet);

    for (const issue of issuesRaw) {
      if (!issue || issue.pull_request || !issue.node_id) continue;
      const authorLogin = String(issue.user?.login || '').toLowerCase();
      const existingItem = projectMeta.itemsByContentId.get(issue.node_id);
      if (!existingItem && authorLogin !== allowedActor) continue;

      activeContentIds.add(issue.node_id);
      let statusName = deriveProjectStatus({ state: issue.state, labels: issue.labels, isPullRequest: false });
      // Never downgrade Blocked / In Progress / Waiting Review back to Todo simply because a repo lacks custom status:* labels
      if (
        existingItem &&
        statusName === 'Todo' &&
        existingItem.currentStatus &&
        existingItem.currentStatus !== 'Todo'
      ) {
        statusName = existingItem.currentStatus;
      }
      const priorityName = deriveProjectPriority(issue.labels);
      syncItemToProject({ projectMeta, contentNodeId: issue.node_id, statusName, stageName, priorityName, runGraphqlFn });
      syncedCount += 1;
    }
  }

  // Sync active recent local branches (updated in last 7 days, no PR opened yet) as Draft cards.
  const existingBranchCards = new Map();
  for (const item of projectMeta.items) {
    if (item.itemType !== 'DRAFT_ISSUE') continue;
    const match = String(item.body || '').match(SYNC_BRANCH_MARKER_RE);
    if (match) {
      existingBranchCards.set(`${match[1].toLowerCase()}:${match[2]}`, item);
    }
  }

  const activeBranchKeys = new Set();
  for (const repoCfg of reposList) {
    if (!repoCfg.hasLocalClone || !repoCfg.localPath || !fs.existsSync(path.join(repoCfg.localPath, '.git'))) continue;
    const defBranch = repoCfg.defaultBranch || 'main';
    const openPrSet = openPrBranchesByRepo.get(repoCfg.repo.toLowerCase()) || new Set();
    const branches = listUnmergedLocalRemoteBranches(repoCfg.localPath, defBranch, { limit: 5 });

    for (const b of branches) {
      if (openPrSet.has(b.branch)) continue;
      const updatedMs = Date.parse(b.updatedAt || '') || 0;
      if (!updatedMs || nowMs - updatedMs > ACTIVE_BRANCH_MAX_AGE_MS) continue;

      const diff = inspectLocalBranchDiff(repoCfg.localPath, defBranch, b.branch);
      if (!diff.available || diff.aheadCount <= 0) continue;

      const key = `${repoCfg.repo.toLowerCase()}:${b.branch}`;
      activeBranchKeys.add(key);

      const shortRepo = repoCfg.shortName || repoCfg.repo.split('/').pop();
      const cardTitle = `[分支 · ${shortRepo}] ${b.branch}`.slice(0, 120);
      const topFiles = diff.files.slice(0, 6).map((f) => `- \`${f.path}\` (+${f.added}/-${f.deleted})`);
      const cardBody = [
        `> 本地活跃开发分叉（尚未开启 GitHub PR）`,
        ``,
        `- **仓库**：\`${repoCfg.repo}\``,
        `- **分支**：\`${b.branch}\` → \`${defBranch}\`（领先 ${diff.aheadCount} 个提交）`,
        diff.commits[0]?.subject ? `- **最新提交**：${diff.commits[0].subject}` : '',
        topFiles.length ? `\n### 涉及改动\n${topFiles.join('\n')}` : '',
        ``,
        `<!-- sync-branch:${repoCfg.repo}:${b.branch} -->`,
      ]
        .filter(Boolean)
        .join('\n');

      const existing = existingBranchCards.get(key);
      const stageName = deriveProjectStage(repoCfg);
      if (existing) {
        if (existing.isArchived) {
          unarchiveProjectItem({ projectMeta, itemId: existing.id, runGraphqlFn });
        }
        if (existing.title !== cardTitle || existing.body !== cardBody || existing.currentStatus !== 'In Progress' || existing.isArchived) {
          updateProjectDraftIssue({
            projectMeta,
            itemId: existing.id,
            draftIssueId: existing.draftIssueId,
            title: cardTitle,
            body: cardBody,
            statusName: 'In Progress',
            stageName,
            runGraphqlFn,
          });
          branchCardsSynced += 1;
        }
      } else {
        addProjectDraftIssue({
          projectMeta,
          title: cardTitle,
          body: cardBody,
          statusName: 'In Progress',
          stageName,
          runGraphqlFn,
        });
        branchCardsSynced += 1;
      }
    }
  }

  for (const [key, item] of existingBranchCards.entries()) {
    if (activeBranchKeys.has(key) || item.isArchived) continue;
    setProjectItemFields({ projectMeta, itemId: item.id, statusName: 'Done', runGraphqlFn });
    archiveProjectItem({ projectMeta, itemId: item.id, runGraphqlFn });
    branchCardsArchived += 1;
  }

  for (const item of projectMeta.items) {
    if (!item.contentId || activeContentIds.has(item.contentId)) continue;
    const isClosed = item.merged || item.state === 'CLOSED' || item.state === 'MERGED';
    if (isClosed && item.currentStatus !== 'Done') {
      setProjectItemFields({ projectMeta, itemId: item.id, statusName: 'Done', runGraphqlFn });
      closedUpdatedCount += 1;
    }
  }

  const finalMeta = loadProjectMetadata(owner, number, { runGraphqlFn });
  return {
    projectUrl: finalMeta.url,
    boardViews: finalMeta.views.map((v) => ({ number: v.number, name: v.name, layout: v.layout })),
    totalItemsInProject: finalMeta.items.length,
    syncedRepos: reposList.length,
    syncedCount,
    branchCardsSynced,
    branchCardsArchived,
    closedUpdatedCount,
    skippedDependabotPrs,
  };
}

function parseArgs(argv) {
  const opts = {
    configPath: path.join(__dirname, 'repos.local.json'),
    setupBoard: false,
    syncAll: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--setup-board') {
      opts.setupBoard = true;
    } else if (arg === '--sync-all') {
      opts.syncAll = true;
    } else if (arg === '--config' && i + 1 < argv.length) {
      i += 1;
      opts.configPath = path.resolve(argv[i]);
    } else {
      throw new Error(`Unknown flag: ${arg}`);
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
    const opts = parseArgs(process.argv.slice(2));
    const config = JSON.parse(fs.readFileSync(opts.configPath, 'utf8'));
    const summary = opts.syncAll
      ? await syncAllReposToProject(config, { setupBoard: opts.setupBoard })
      : opts.setupBoard
        ? {
            views: ensureProjectSetup(
              config.project?.owner || config.allowedActor || 'qiezixin-peng',
              Number(config.project?.number ?? 1),
            ).views,
          }
        : { message: 'Specify --setup-board and/or --sync-all' };
    console.log(JSON.stringify(summary, null, 2));
  })().catch((err) => {
    console.error(`[project-sync] ${err?.stack || err}`);
    process.exitCode = 1;
  });
}
