import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const DEFAULT_DEDUP_TTL_MS = 24 * 60 * 60 * 1000;
const NOTIFIABLE_EVENTS = new Set(['blocked', 'require_approval', 'handoff_done']);
const PS_APP_ID = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe';

/**
 * Return true only for events requiring human intervention or approval.
 */
export function shouldNotifyEvent(eventType, config) {
  if (config?.notifications?.enabled === false) {
    return false;
  }
  return NOTIFIABLE_EVENTS.has(String(eventType || '').trim().toLowerCase());
}

/**
 * Escape XML metacharacters cleanly before embedding text inside Toast XML.
 */
export function escapeXml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Build concise title, single-line body, and optional GitHub @mention prefix for blocked events.
 */
export function buildBlockedNotification({
  repo,
  issueNumber,
  title,
  reason,
  url,
  eventType = 'blocked',
  mentionActor = null,
}) {
  const repoShort = String(repo || 'repo').split('/').pop();
  const normalizedType = String(eventType).toLowerCase();
  const prefixLabel =
    normalizedType === 'require_approval'
      ? '需人工审批'
      : normalizedType === 'handoff_done'
        ? '接力完成'
        : '受阻需人工决策';
  const refSuffix = Number(issueNumber) > 0 ? `#${issueNumber}` : '';
  const notifyTitle = `[${prefixLabel}] ${repoShort}${refSuffix}`;

  const cleanIssueTitle = String(title || '').replace(/[\r\n]+/g, ' ').trim();
  const cleanReason = String(reason || '').replace(/[\r\n]+/g, ' ').trim();
  const summaryParts = [cleanIssueTitle, cleanReason].filter(Boolean);
  const notifyBody = summaryParts.join(' — ').slice(0, 220) || `请检查 ${url || `${repo}#${issueNumber}`}`;

  const mentionPrefix = mentionActor ? `@${String(mentionActor).trim()} ` : '';
  return {
    title: notifyTitle,
    body: notifyBody,
    url: url || '',
    mentionPrefix,
  };
}

function readDedupStore(stateFilePath) {
  try {
    if (!fs.existsSync(stateFilePath)) return {};
    const parsed = JSON.parse(fs.readFileSync(stateFilePath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writeDedupStore(stateFilePath, data) {
  fs.mkdirSync(path.dirname(stateFilePath), { recursive: true });
  fs.writeFileSync(stateFilePath, JSON.stringify(data, null, 2), 'utf8');
}

/**
 * Persist and check a 24h dedup key so identical blocked items do not spam notifications.
 */
export function shouldEmitDeduped(
  stateFilePath,
  dedupKey,
  { nowMs = Date.now(), ttlMs = DEFAULT_DEDUP_TTL_MS } = {},
) {
  if (!dedupKey) return true;
  const store = readDedupStore(stateFilePath);
  const pruned = {};
  for (const [k, ts] of Object.entries(store)) {
    if (typeof ts === 'number' && nowMs - ts < ttlMs) {
      pruned[k] = ts;
    }
  }
  if (typeof pruned[dedupKey] === 'number' && nowMs - pruned[dedupKey] < ttlMs) {
    return false;
  }
  pruned[dedupKey] = nowMs;
  writeDedupStore(stateFilePath, pruned);
  return true;
}

/**
 * Remove a dedup key (e.g. when an Issue transitions cleanly back out of blocked state).
 */
export function clearDedupKey(stateFilePath, dedupKey) {
  if (!dedupKey || !fs.existsSync(stateFilePath)) return;
  const store = readDedupStore(stateFilePath);
  if (Object.prototype.hasOwnProperty.call(store, dedupKey)) {
    delete store[dedupKey];
    writeDedupStore(stateFilePath, store);
  }
}

/**
 * Show a best-effort native Windows desktop notification without shell string interpolation.
 */
export function sendWindowsToast({ title, body, url = '' }) {
  if (process.platform !== 'win32') {
    return false;
  }
  const psScript = `
    $tTitle = [System.Security.SecurityElement]::Escape($env:TOAST_TITLE)
    $tBody = [System.Security.SecurityElement]::Escape($env:TOAST_BODY)
    try {
      [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
      [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null
      $xml = New-Object Windows.Data.Xml.Dom.XmlDocument
      $xml.LoadXml("<toast><visual><binding template='ToastGeneric'><text>$tTitle</text><text>$tBody</text></binding></visual></toast>")
      $toast = [Windows.UI.Notifications.ToastNotification]::new($xml)
      [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('${PS_APP_ID}').Show($toast)
      exit 0
    } catch {
      try {
        Add-Type -AssemblyName System.Windows.Forms
        Add-Type -AssemblyName System.Drawing
        $ni = New-Object System.Windows.Forms.NotifyIcon
        $ni.Icon = [System.Drawing.SystemIcons]::Information
        $ni.Visible = $true
        $ni.ShowBalloonTip(5000, $env:TOAST_TITLE, $env:TOAST_BODY, [System.Windows.Forms.ToolTipIcon]::Warning)
        Start-Sleep -Milliseconds 1500
        $ni.Dispose()
        exit 0
      } catch {
        exit 1
      }
    }
  `;

  try {
    const res = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', psScript],
      {
        env: {
          ...process.env,
          TOAST_TITLE: String(title || '').slice(0, 120),
          TOAST_BODY: String(body || '').slice(0, 240),
          TOAST_URL: String(url || ''),
        },
        windowsHide: true,
        timeout: 10000,
        encoding: 'utf8',
      },
    );
    return !res.error && res.status === 0;
  } catch {
    return false;
  }
}

/**
 * Enforce blocked-only notification policy and emit a deduplicated desktop notification when required.
 */
export function notifyIfBlocked(config, stateDir, payload) {
  if (!shouldNotifyEvent(payload?.eventType, config)) {
    return { notified: false, reason: 'policy_filtered' };
  }
  const dedupFile = path.join(stateDir, 'notified.json');
  const dedupKey = `${payload.repo}#${payload.issueNumber}:${payload.eventType}:${String(payload.reason || '').slice(0, 80)}`;
  if (!shouldEmitDeduped(dedupFile, dedupKey)) {
    return { notified: false, reason: 'deduped' };
  }

  const msg = buildBlockedNotification({
    ...payload,
    mentionActor: config?.notifications?.githubMention === false ? null : (config?.allowedActor || 'qiezixin-peng'),
  });
  if (config?.notifications?.windowsToast === false) {
    return { notified: false, reason: 'toast_disabled', message: msg };
  }

  const ok = sendWindowsToast(msg);
  return { notified: ok, reason: ok ? 'sent' : 'toast_failed', message: msg };
}
