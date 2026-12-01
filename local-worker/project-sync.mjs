#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { runCommand } from './antigravity-worker.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const DESIRED_STATUS_OPTIONS = [
  { name: 'Todo', color: 'GRAY', description: '待分诊 / 等待 AI 认领' },
  { name: 'In Progress', color: 'BLUE', description: '本机 Antigravity 或人工处理中' },
  { name: 'Waiting Review', color: 'PURPLE', description: '已提 PR，等待人工 Review 与合并' },
  { name: 'Blocked', color: 'RED', description: '受阻等待人工决策或输入' },
  { name: 'Done', color: 'GREEN', description: '已完成并关闭 / 合并' },
];

const PRIORITY_LABEL_MAP = new Map([
  ['priority:p0', 'P0-紧急'],
  ['priority:p1', 'P1-高'],
  ['priority:p2', 'P2-常规'],
]);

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

function runGraphql(query, variables = {}) {
  const res = runCommand('gh', ['api', 'graphql', '--input', '-'], {
    input: JSON.stringify({ query, variables }),
    timeoutMs: 60000,
  });
  const parsed = JSON.parse(res.stdout || '{}');
  if (Array.isArray(parsed.errors) && parsed.errors.length > 0) {
    throw new Error(`GitHub GraphQL error: ${parsed.errors.map((e) => e.message).join('; ')}`);
  }
  return parsed.data;
}

/**
 * Load Project v2 metadata, fields, views, and all items cleanly with cursor pagination.
 */
export function loadProjectMetadata(owner, number) {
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
            fieldValueByName(name: "Status") {
              ... on ProjectV2ItemFieldSingleSelectValue { name optionId }
            }
            content {
              ... on Issue { id number title url state repository { nameWithOwner } }
              ... on PullRequest { id number title url state merged isDraft repository { nameWithOwner } }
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
    const data = runGraphql(query, { owner, number, cursor });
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
      allItems.push({
        id: node.id,
        currentStatus: node.fieldValueByName?.name || null,
        contentId: node.content?.id || null,
        number: node.content?.number || null,
        title: node.content?.title || '',
        url: node.content?.url || '',
        repo: node.content?.repository?.nameWithOwner || '',
        state: node.content?.state || null,
        merged: Boolean(node.content?.merged),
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
export function ensureProjectSetup(owner, number) {
  let meta = loadProjectMetadata(owner, number);
  const statusField = meta.fieldsByName.get('Status');
  if (!statusField) {
    throw new Error(`Project #${number} is missing the Status single-select field`);
  }

  const nextOptions = DESIRED_STATUS_OPTIONS.map((spec) => {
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
  });

  const needsStatusUpdate =
    statusField.options.length !== nextOptions.length ||
    nextOptions.some((opt, idx) => {
      const cur = statusField.options[idx];
      return !cur || cur.name !== opt.name || cur.color !== opt.color || (cur.description || '') !== opt.description;
    });

  if (needsStatusUpdate) {
    runGraphql(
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
    runGraphql(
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

  meta = loadProjectMetadata(owner, number);
  const hasTable = meta.views.some((v) => v.layout === 'TABLE_LAYOUT');
  if (!hasTable) {
    runGraphql(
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
    meta = loadProjectMetadata(owner, number);
  }
  return meta;
}

function setSingleSelectValue(projectId, itemId, fieldObj, optionName) {
  if (!fieldObj || !optionName) return;
  const opt = fieldObj.optionsByName.get(optionName);
  if (!opt) return;
  runGraphql(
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
 * Add or update a GitHub Issue/PR in Project v2 with Status, 阶段, and 优先级.
 */
export function syncItemToProject({ projectMeta, contentNodeId, statusName, stageName, priorityName }) {
  if (!projectMeta || !contentNodeId) return null;
  const added = runGraphql(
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
  const itemId = added?.addProjectV2ItemById?.item?.id;
  if (!itemId) return null;

  setSingleSelectValue(projectMeta.id, itemId, projectMeta.fieldsByName.get('Status'), statusName);
  setSingleSelectValue(projectMeta.id, itemId, projectMeta.fieldsByName.get('阶段'), stageName);
  if (priorityName) {
    setSingleSelectValue(projectMeta.id, itemId, projectMeta.fieldsByName.get('优先级'), priorityName);
  }
  return itemId;
}

/**
 * Sync all open Issues, non-Dependabot PRs, and closed existing Project items across configured repos.
 */
export function syncAllReposToProject(config, { setupBoard = false } = {}) {
  const owner = config.project?.owner || config.allowedActor || 'qiezixin-peng';
  const number = Number(config.project?.number ?? 1);

  if (setupBoard) {
    ensureProjectSetup(owner, number);
  }
  const projectMeta = loadProjectMetadata(owner, number);

  let syncedCount = 0;
  let skippedDependabotPrs = 0;
  let closedUpdatedCount = 0;
  const activeContentIds = new Set();

  for (const repoCfg of config.repos || []) {
    if (repoCfg.projectSync === false) continue;

    const stageName = deriveProjectStage(repoCfg);
    const openIssuesRaw = JSON.parse(
      runCommand('gh', ['api', '--paginate', '--slurp', `repos/${repoCfg.repo}/issues?state=open&per_page=50`]).stdout || '[]',
    ).flat();

    for (const issue of openIssuesRaw) {
      if (!issue || issue.pull_request || !issue.node_id) continue;
      activeContentIds.add(issue.node_id);
      const statusName = deriveProjectStatus({ state: issue.state, labels: issue.labels, isPullRequest: false });
      const priorityName = deriveProjectPriority(issue.labels);
      syncItemToProject({ projectMeta, contentNodeId: issue.node_id, statusName, stageName, priorityName });
      syncedCount += 1;
    }

    const openPrsRaw = JSON.parse(
      runCommand('gh', ['api', '--paginate', '--slurp', `repos/${repoCfg.repo}/pulls?state=open&per_page=50`]).stdout || '[]',
    ).flat();

    for (const pr of openPrsRaw) {
      if (!pr || !pr.node_id) continue;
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
      syncItemToProject({ projectMeta, contentNodeId: pr.node_id, statusName, stageName, priorityName });
      syncedCount += 1;
    }
  }

  for (const item of projectMeta.items) {
    if (!item.contentId || activeContentIds.has(item.contentId)) continue;
    const isClosed = item.merged || item.state === 'CLOSED' || item.state === 'MERGED';
    if (isClosed && item.currentStatus !== 'Done') {
      setSingleSelectValue(projectMeta.id, item.id, projectMeta.fieldsByName.get('Status'), 'Done');
      closedUpdatedCount += 1;
    }
  }

  const finalMeta = loadProjectMetadata(owner, number);
  return {
    projectUrl: finalMeta.url,
    boardViews: finalMeta.views.map((v) => ({ number: v.number, name: v.name, layout: v.layout })),
    totalItemsInProject: finalMeta.items.length,
    syncedCount,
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
  try {
    const opts = parseArgs(process.argv.slice(2));
    const config = JSON.parse(fs.readFileSync(opts.configPath, 'utf8'));
    const summary = opts.syncAll
      ? syncAllReposToProject(config, { setupBoard: opts.setupBoard })
      : opts.setupBoard
        ? { views: ensureProjectSetup(config.project?.owner || config.allowedActor || 'qiezixin-peng', Number(config.project?.number ?? 1)).views }
        : { message: 'Specify --setup-board and/or --sync-all' };
    console.log(JSON.stringify(summary, null, 2));
  } catch (err) {
    console.error(`[project-sync] ${err?.stack || err}`);
    process.exitCode = 1;
  }
}
