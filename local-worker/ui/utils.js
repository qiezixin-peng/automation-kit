/**
 * Shared formatting, HTML escaping, repo capability checks, and diff syntax helpers.
 */

export function shortRepoName(repo) {
  const s = String(repo || '').trim();
  return s.includes('/') ? s.split('/').pop() : s;
}

export function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function fmtTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return esc(iso);
  return d.toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

export function relTime(iso) {
  if (!iso) return '未知时间';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return fmtTime(iso);
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return '刚刚';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr} 小时前`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 14) return `${diffDay} 天前`;
  return fmtTime(iso);
}

export function canDevelopRepo(repoObj) {
  if (!repoObj) return false;
  if (repoObj.canDevelop !== undefined) return Boolean(repoObj.canDevelop);
  return Boolean(
    repoObj.enabled &&
      !repoObj.dashboardOnly &&
      !repoObj.readOnly &&
      repoObj.repo !== 'qiezixin-peng/ops-hub',
  );
}

export function showToast(msg, durationMs = 3400) {
  const el = document.getElementById('toast');
  if (!el) return;
  el.textContent = msg;
  el.style.display = 'block';
  clearTimeout(el._timer);
  el._timer = setTimeout(() => {
    el.style.display = 'none';
  }, durationMs);
}

export function ciDotClass(ci) {
  if (!ci) return 'dot';
  if (ci.status !== 'completed') return 'dot run';
  return ci.conclusion === 'success' ? 'dot ok' : 'dot fail';
}

export function renderDiffHtml(diffText) {
  const raw = String(diffText || '');
  if (!raw.trim()) {
    return '<div class="empty-pane">暂无文本 diff 预览（可能是纯二进制文件或仅重命名）。</div>';
  }
  const lines = raw.split(/\r?\n/);
  const htmlLines = lines.map((line) => {
    let cls = 'dl';
    if (line.startsWith('diff --git') || line.startsWith('index ') || line.startsWith('--- ') || line.startsWith('+++ ')) {
      cls = 'dl meta';
    } else if (line.startsWith('@@')) {
      cls = 'dl hunk';
    } else if (line.startsWith('+')) {
      cls = 'dl add';
    } else if (line.startsWith('-')) {
      cls = 'dl del';
    }
    return `<div class="${cls}">${esc(line || ' ')}</div>`;
  });
  return `<div class="diff-viewer">${htmlLines.join('')}</div>`;
}
