(() => {
  'use strict';

  // Defaults from user config:
  // MODULE_FINDER_API_KEY=12345
  // MODULE_FINDER_API_PREFIX=localtest
  // API_DOMAIN=:80
  // MODULE_FINDER_MAX_SCANS=1
  const DEFAULT_CONFIG = {
    baseUrl: '',
    prefix: 'localtest',
    apiKey: '12345',
    maxScans: 1,
  };

  const STORE_CFG = 'mf_test_ui_cfg_v3';
  const STORE_BATCHES = 'mf_test_ui_batches_v2';

  const $ = (id) => document.getElementById(id);

  const state = {
    config: loadConfig(),
    hasProxy: false,
    activeTab: 'status',
    statusData: null,
    statusBatchId: '',
    pollMs: 5000,
    pollTimer: null,

    previewMode: 'curl',
    batchHistory: loadStore(STORE_BATCHES, []),

    resultsRaw: [],
    resultsRawText: '',
    resultsOnly: 'all',
    expandedFindingIdx: null,
    streamAbort: null,

    logs: [],
    expandedLogId: null,
  };

  // =========================================================================
  // Storage & Formatting Helpers
  // =========================================================================
  function loadStore(key, fallback) {
    try {
      const v = localStorage.getItem(key);
      return v ? JSON.parse(v) : fallback;
    } catch {
      return fallback;
    }
  }

  function saveStore(key, val) {
    try {
      localStorage.setItem(key, JSON.stringify(val));
    } catch {}
  }

  function normalizeBaseUrl(raw) {
    const s = String(raw ?? '').trim();
    if (!s) return '';
    if (/^https?:\/\//i.test(s)) return s.replace(/\/+$/, '');
    if (s === ':80') return 'http://localhost';
    if (s.startsWith(':')) return `http://localhost${s}`;
    if (/^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(:\d+)?$/i.test(s) || /:\d+$/.test(s)) {
      return `http://${s}`.replace(/\/+$/, '');
    }
    return `https://${s}`.replace(/\/+$/, '');
  }

  function cleanPrefix(raw) {
    return String(raw || '').trim().replace(/^\/+|\/+$/g, '') || 'localtest';
  }

  function loadConfig() {
    const saved = loadStore(STORE_CFG, null);
    if (!saved || typeof saved !== 'object') return { ...DEFAULT_CONFIG };
    return {
      baseUrl: typeof saved.baseUrl === 'string' ? normalizeBaseUrl(saved.baseUrl) : DEFAULT_CONFIG.baseUrl,
      prefix: cleanPrefix(saved.prefix ?? DEFAULT_CONFIG.prefix),
      apiKey: typeof saved.apiKey === 'string' ? saved.apiKey : DEFAULT_CONFIG.apiKey,
      maxScans: Math.max(1, Number.parseInt(saved.maxScans, 10) || DEFAULT_CONFIG.maxScans),
    };
  }

  function saveConfigFromBar() {
    state.config = {
      baseUrl: normalizeBaseUrl($('cfgBaseUrl').value),
      prefix: cleanPrefix($('cfgPrefix').value),
      apiKey: $('cfgApiKey').value,
      maxScans: Math.max(1, Number.parseInt($('cfgMaxScans').value, 10) || 1),
    };
    saveStore(STORE_CFG, state.config);
    syncConfigLabels();
  }

  function syncConfigInputs() {
    $('cfgBaseUrl').value = state.config.baseUrl;
    $('cfgPrefix').value = state.config.prefix;
    $('cfgApiKey').value = state.config.apiKey;
    $('cfgMaxScans').value = String(state.config.maxScans);
    syncConfigLabels();
  }

  function syncConfigLabels() {
    $('batchEndpointLabel').textContent = `/${state.config.prefix}/batch-request`;
    $('deleteEndpointLabel').textContent = `/${state.config.prefix}/delete`;
    $('cntCapacity').textContent = `/ ${state.config.maxScans}`;
    const running = state.statusData?.counts?.running ?? (state.statusData?.running?.length || 0);
    $('tabStatusCount').textContent = `${running}/${state.config.maxScans}`;
    updateBatchPreview();
    updateDeletePreview();
  }

  function esc(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function safeUrl(u) {
    try {
      const parsed = new URL(u);
      return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.href : null;
    } catch {
      return null;
    }
  }

  function fmtDur(sec) {
    if (sec == null || !Number.isFinite(sec) || sec < 0) return '—';
    const t = Math.floor(sec);
    const h = Math.floor(t / 3600);
    const m = Math.floor((t % 3600) / 60);
    const s = t % 60;
    if (h > 0) return `${h}h ${m}m ${s}s`;
    if (m > 0) return `${m}m ${s}s`;
    return `${s}s`;
  }

  function fmtBytes(n) {
    const b = Number(n || 0);
    if (b < 1024) return `${b} B`;
    if (b < 1048576) return `${(b / 1024).toFixed(1)} KB`;
    return `${(b / 1048576).toFixed(2)} MB`;
  }

  function fullUrl(path) {
    const p = path.startsWith('/') ? path : `/${path}`;
    return state.config.baseUrl ? `${state.config.baseUrl}${p}` : p;
  }

  function buildCurl(method, path, body = null, auth = true) {
    const base = state.config.baseUrl || (window.location.origin !== 'null' ? window.location.origin : 'http://localhost');
    const url = `${base}${path.startsWith('/') ? path : '/' + path}`;
    const parts = [`curl -s${method !== 'GET' ? ` -X ${method}` : ''} "${url}"`];
    if (auth && state.config.apiKey) parts.push(`  -H "X-API-Key: ${state.config.apiKey}"`);
    if (body !== null && body !== undefined) {
      const str = typeof body === 'string' ? body : JSON.stringify(body, null, 2);
      parts.push(`  -H "Content-Type: application/json"`);
      parts.push(`  -d '${str.replace(/'/g, `'\\''`)}'`);
    }
    return parts.join(' \\\n');
  }

  async function copyToClipboard(text, btnEl = null) {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    if (btnEl) {
      const orig = btnEl.textContent;
      btnEl.textContent = 'Copied';
      setTimeout(() => {
        btnEl.textContent = orig;
      }, 1200);
    }
  }

  function logRequest(entry) {
    state.logs.unshift({
      id: `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      time: new Date().toLocaleTimeString(),
      ...entry,
    });
    if (state.logs.length > 100) state.logs.length = 100;
    $('tabLogsCount').textContent = String(state.logs.length);
    if (state.activeTab === 'logs') renderLogs();
  }

  // =========================================================================
  // Core HTTP Client
  // =========================================================================
  function buildFetchTarget(path, headers) {
    const p = path.startsWith('/') ? path : `/${path}`;
    if (state.hasProxy) {
      if (state.config.baseUrl) {
        headers['X-Proxy-Target'] = state.config.baseUrl;
      }
      return p;
    }
    return fullUrl(p);
  }

  async function apiFetch(method, path, { body = null, auth = true, signal = null } = {}) {
    const headers = {};
    if (auth && state.config.apiKey) headers['X-API-Key'] = state.config.apiKey;
    const url = buildFetchTarget(path, headers);
    let payload = null;
    if (body !== null && body !== undefined) {
      headers['Content-Type'] = 'application/json';
      payload = typeof body === 'string' ? body : JSON.stringify(body);
    }
    const curl = buildCurl(method, path, body, auth);
    const t0 = performance.now();

    try {
      const resp = await fetch(url, { method, headers, body: payload, signal });
      const ms = Math.round(performance.now() - t0);
      const text = await resp.text();
      let json = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {}

      logRequest({ method, path, status: resp.status, ok: resp.ok, ms, size: text.length, curl, bodyText: text });
      return { ok: resp.ok, status: resp.status, statusText: resp.statusText, ms, text, json, curl };
    } catch (err) {
      const ms = Math.round(performance.now() - t0);
      if (err?.name !== 'AbortError') {
        logRequest({ method, path, status: 'ERR', ok: false, ms, size: 0, curl, bodyText: err.message });
      }
      throw err;
    }
  }

  // =========================================================================
  // 1. Health Check (GET /health)
  // =========================================================================
  async function checkHealth() {
    const dot = $('healthDot');
    const txt = $('healthText');
    const errBox = $('connectionError');

    try {
      const res = await apiFetch('GET', '/health', { auth: false });
      const ok = res.ok && res.json && res.json.ok === true;
      if (ok) {
        dot.className = 'dot ok';
        txt.textContent = `Health OK (${res.ms}ms)`;
        errBox.hidden = true;
      } else {
        dot.className = 'dot err';
        txt.textContent = `Health ${res.status}`;
        $('connectionErrorMsg').textContent = `GET ${fullUrl('/health')} returned HTTP ${res.status}.`;
        errBox.hidden = false;
      }
      return ok;
    } catch (err) {
      dot.className = 'dot err';
      txt.textContent = 'Offline';
      const targetUrl = fullUrl('/health');
      const isCrossOrigin = state.config.baseUrl && window.location.origin !== 'null' && !targetUrl.startsWith(window.location.origin);
      $('connectionErrorMsg').textContent = isCrossOrigin
        ? `Blocked or unreachable: ${targetUrl} (${err.message}). Because this page is on ${window.location.origin} and the API is locked down without CORS headers, the browser blocks cross-origin requests. Serve this UI on the same origin as the API (or enable CORS for ${window.location.origin}).`
        : `Cannot reach ${targetUrl} (${err.message}). Verify the API server is running.`;
      errBox.hidden = false;
      return false;
    }
  }

  // =========================================================================
  // 2. Status Tab (GET /<prefix>/status)
  // =========================================================================
  function statusPath() {
    const base = `/${state.config.prefix}/status`;
    const params = new URLSearchParams();
    if (state.statusBatchId) params.set('batch_id', state.statusBatchId);
    const lim = Number.parseInt($('statusLimitInput')?.value || '', 10);
    if (Number.isInteger(lim) && lim > 0 && lim !== 500) {
      params.set('limit', String(Math.min(2000, lim)));
    }
    const qs = params.toString();
    return qs ? `${base}?${qs}` : base;
  }

  async function fetchStatus() {
    try {
      const res = await apiFetch('GET', statusPath(), { auth: true });
      $('statusRawJson').textContent = res.json ? JSON.stringify(res.json, null, 2) : res.text;
      if (!res.ok) {
        $('statusSyncedAt').textContent = `Error HTTP ${res.status}`;
        return;
      }
      state.statusData = res.json || { counts: {}, running: [], left: [], done: [], failed: [] };
      $('statusSyncedAt').textContent = `Synced ${new Date().toLocaleTimeString()} (${res.ms}ms)`;
      renderStatus();
      updateScopeSuggestions();
    } catch (err) {
      $('statusSyncedAt').textContent = `Error: ${err.message}`;
    }
  }

  function renderStatus() {
    const d = state.statusData;
    if (!d) return;

    const running = Array.isArray(d.running) ? d.running : [];
    const left = Array.isArray(d.left) ? d.left : [];
    const done = Array.isArray(d.done) ? d.done : [];
    const failed = Array.isArray(d.failed) ? d.failed : [];
    const c = d.counts || {};

    const nRun = c.running ?? running.length;
    const nLeft = c.left ?? left.length;
    const nDone = c.done ?? done.length;
    const nFail = c.failed ?? failed.length;

    $('cntRunning').textContent = String(nRun);
    $('cntCapacity').textContent = `/ ${state.config.maxScans}`;
    $('cntLeft').textContent = String(nLeft);
    $('cntDone').textContent = String(nDone);
    $('cntFailed').textContent = String(nFail);
    $('tabStatusCount').textContent = `${nRun}/${state.config.maxScans}`;

    // Batch dropdown
    const batchMap = new Map();
    [...running, ...left, ...done, ...failed].forEach((s) => {
      if (s.batch_id && !batchMap.has(s.batch_id)) batchMap.set(s.batch_id, s.target || '');
    });
    state.batchHistory.forEach((b) => {
      if (b.batch_id && !batchMap.has(b.batch_id)) batchMap.set(b.batch_id, `${b.count} target(s)`);
    });
    const opts = ['<option value="">All batches</option>'];
    for (const [bid, info] of batchMap.entries()) {
      opts.push(`<option value="${esc(bid)}" ${bid === state.statusBatchId ? 'selected' : ''}>${esc(bid.slice(0, 14))}… (${esc(info)})</option>`);
    }
    $('statusBatchSelect').innerHTML = opts.join('');
    $('statusFilterClearBtn').hidden = !state.statusBatchId;

    // Running
    const runBox = $('runningList');
    if (running.length === 0) {
      runBox.innerHTML = '<div class="empty-box">No running scans.</div>';
    } else {
      runBox.innerHTML = running
        .map((s) => {
          const p = s.progress || {};
          const counts = p.counts || {};
          const js = p.parsing?.js || { done: 0, total: 0 };
          const pkg = p.parsing?.pkg || { done: 0, total: 0 };
          const reg = p.registry || { done: 0, total: 0 };
          const jsPct = js.total ? Math.min(100, Math.round((js.done / js.total) * 100)) : 0;
          const pkgPct = pkg.total ? Math.min(100, Math.round((pkg.done / pkg.total) * 100)) : 0;
          const regPct = reg.total ? Math.min(100, Math.round((reg.done / reg.total) * 100)) : 0;
          const elapsed = s.started_at ? fmtDur(Date.now() / 1000 - Number(s.started_at)) : '—';

          return `
            <div class="scan-card">
              <div class="scan-card-top">
                <div>
                  <strong class="mono" style="font-size:16px;">${esc(s.target)}</strong>
                  <span class="tag info" style="margin-left:8px;">${esc(p.phase || s.phase || 'running')}</span>
                  <span class="tag" style="margin-left:4px;">${esc(s.mode || 'domain')}</span>
                  <div class="muted mono" style="margin-top:4px;">
                    scan_id: <button type="button" class="link-btn mono" data-copy="${esc(s.scan_id)}">${esc(s.scan_id)}</button>
                    · batch_id: <button type="button" class="link-btn mono" data-filter-batch="${esc(s.batch_id)}">${esc(s.batch_id)}</button>
                    · elapsed: ${esc(elapsed)}
                  </div>
                </div>
                <div class="row-gap">
                  <button type="button" class="btn btn-sm" data-stream-scan="${esc(s.scan_id)}" data-stream-only="failures">Failures</button>
                  <button type="button" class="btn btn-sm btn-ghost" data-stream-scan="${esc(s.scan_id)}" data-stream-only="all" title="Returns 409 while running">Test batch-get (409)</button>
                </div>
              </div>

              <div class="scan-metrics mono">
                <span>subdomains: <strong>${counts.subdomains ?? 0}</strong></span>
                <span>live_hosts: <strong>${counts.live_hosts ?? 0}</strong></span>
                <span>files_found: <strong>${counts.files_found ?? 0}</strong></span>
                <span>blocked: <strong>${counts.blocked ?? 0}</strong></span>
              </div>

              <div class="prog-grid mono">
                <div class="prog-item">
                  <div class="prog-head"><span>parsing.js</span><span>${js.done ?? 0}/${js.total ?? 0} (${jsPct}%)</span></div>
                  <div class="prog-track"><div class="prog-bar" style="width:${jsPct}%"></div></div>
                </div>
                <div class="prog-item">
                  <div class="prog-head"><span>parsing.pkg</span><span>${pkg.done ?? 0}/${pkg.total ?? 0} (${pkgPct}%)</span></div>
                  <div class="prog-track"><div class="prog-bar" style="width:${pkgPct}%"></div></div>
                </div>
                <div class="prog-item">
                  <div class="prog-head"><span>registry</span><span>${reg.done ?? 0}/${reg.total ?? 0} (${regPct}%)</span></div>
                  <div class="prog-track"><div class="prog-bar" style="width:${regPct}%"></div></div>
                </div>
              </div>
            </div>
          `;
        })
        .join('');
    }

    // Left (Queued)
    const leftTb = $('leftTbody');
    if (left.length === 0) {
      leftTb.innerHTML = '<tr><td colspan="7" class="empty-cell">No queued scans.</td></tr>';
    } else {
      const sorted = [...left].sort((a, b) => (a.queue_position ?? 9999) - (b.queue_position ?? 9999));
      leftTb.innerHTML = sorted
        .map((s) => {
          const wait = s.created_at ? fmtDur(Date.now() / 1000 - Number(s.created_at)) : '—';
          return `
            <tr>
              <td class="mono"><strong>#${esc(s.queue_position ?? '—')}</strong></td>
              <td class="mono"><strong>${esc(s.target)}</strong></td>
              <td class="mono">${esc(s.mode || 'domain')}</td>
              <td class="mono"><button type="button" class="link-btn mono" data-filter-batch="${esc(s.batch_id)}">${esc(s.batch_id)}</button></td>
              <td class="mono"><button type="button" class="link-btn mono" data-copy="${esc(s.scan_id)}">${esc(s.scan_id)}</button></td>
              <td class="mono muted">${esc(wait)}</td>
              <td><button type="button" class="btn btn-sm" data-stream-scan="${esc(s.scan_id)}" data-stream-only="failures">Failures</button></td>
            </tr>
          `;
        })
        .join('');
    }

    // Done
    const doneTb = $('doneTbody');
    if (done.length === 0) {
      doneTb.innerHTML = '<tr><td colspan="6" class="empty-cell">No completed scans.</td></tr>';
    } else {
      doneTb.innerHTML = done
        .map((s) => {
          const dur =
            s.started_at && s.finished_at
              ? fmtDur(Number(s.finished_at) - Number(s.started_at))
              : s.finished_at
                ? new Date(Number(s.finished_at) * 1000).toLocaleTimeString()
                : 'done';
          const summaryText =
            s.summary && typeof s.summary === 'object'
              ? Object.entries(s.summary)
                  .slice(0, 4)
                  .map(([k, v]) => `${k}:${v}`)
                  .join(' · ')
              : '';
          return `
            <tr>
              <td class="mono">
                <strong>${esc(s.target)}</strong>
                ${s.partial ? ' <span class="tag med">partial</span>' : ''}
                ${summaryText ? `<div class="muted" style="font-size:0.84rem;">${esc(summaryText)}</div>` : ''}
              </td>
              <td class="mono">${esc(s.mode || 'domain')}</td>
              <td class="mono"><button type="button" class="link-btn mono" data-filter-batch="${esc(s.batch_id)}">${esc(s.batch_id)}</button></td>
              <td class="mono"><button type="button" class="link-btn mono" data-copy="${esc(s.scan_id)}">${esc(s.scan_id)}</button></td>
              <td class="mono muted">${esc(dur)}</td>
              <td>
                <div class="row-gap">
                  <button type="button" class="btn btn-sm btn-primary" data-stream-scan="${esc(s.scan_id)}" data-stream-only="all">All</button>
                  <button type="button" class="btn btn-sm" data-stream-scan="${esc(s.scan_id)}" data-stream-only="private">Private</button>
                  <button type="button" class="btn btn-sm btn-ghost" data-stream-scan="${esc(s.scan_id)}" data-stream-only="failures">Failures</button>
                  <button type="button" class="btn btn-sm btn-ghost" data-delete-scan="${esc(s.scan_id)}" title="Open in Delete tab">Del</button>
                </div>
              </td>
            </tr>
          `;
        })
        .join('');
    }

    // Failed
    const failTb = $('failedTbody');
    if (failed.length === 0) {
      failTb.innerHTML = '<tr><td colspan="5" class="empty-cell">No failed scans.</td></tr>';
    } else {
      failTb.innerHTML = failed
        .map((s) => {
          const errMsg = s.error || s.reason || s.message || 'Failed';
          return `
            <tr>
              <td class="mono"><strong>${esc(s.target)}</strong></td>
              <td class="mono">${esc(s.mode || 'domain')}</td>
              <td class="mono"><button type="button" class="link-btn mono" data-copy="${esc(s.scan_id)}">${esc(s.scan_id)}</button></td>
              <td style="color:var(--danger);">${esc(errMsg)}</td>
              <td>
                <div class="row-gap">
                  <button type="button" class="btn btn-sm" data-stream-scan="${esc(s.scan_id)}" data-stream-only="failures">Failures</button>
                  <button type="button" class="btn btn-sm" data-requeue-target="${esc(s.target)}" data-requeue-mode="${esc(s.mode || 'domain')}">Re-queue</button>
                </div>
              </td>
            </tr>
          `;
        })
        .join('');
    }
  }

  // =========================================================================
  // 3. Batch Request Tab (POST /<prefix>/batch-request)
  // =========================================================================
  function parseLines(text) {
    return String(text || '')
      .split(/[\r\n,]+/)
      .map((s) => s.trim())
      .filter(Boolean);
  }

  function addHeaderRow(key = '', val = '') {
    const row = document.createElement('div');
    row.className = 'kv-row';
    row.innerHTML = `
      <input type="text" class="mono h-key" placeholder="Header name" value="${esc(key)}" />
      <input type="text" class="mono h-val" placeholder="Header value" value="${esc(val)}" />
      <button type="button" class="btn btn-sm h-del">×</button>
    `;
    row.querySelector('.h-key').addEventListener('input', updateBatchPreview);
    row.querySelector('.h-val').addEventListener('input', updateBatchPreview);
    row.querySelector('.h-del').addEventListener('click', () => {
      row.remove();
      updateBatchPreview();
    });
    $('headersContainer').appendChild(row);
    updateBatchPreview();
  }

  function getSelectedParsers() {
    return [...document.querySelectorAll('#parsersCheckboxes input[type="checkbox"]:checked')].map((el) => el.value);
  }

  function buildBatchPayload() {
    if ($('batchRawToggle').checked) {
      try {
        return JSON.parse($('batchRawInput').value || '{}');
      } catch {
        return null;
      }
    }

    const targets = parseLines($('batchTargets').value);
    const mode = $('batchMode').value;
    const payload = { targets, mode };

    const prof = $('batchProfile').value.trim();
    if (prof) payload.profile = prof;

    const parsers = getSelectedParsers();
    if (parsers.length > 0 && parsers.length < 6) {
      payload.parsers = parsers;
    }

    const prio = Number.parseInt($('batchPriority').value, 10);
    if (Number.isInteger(prio) && prio > 0) {
      payload.priority = Math.min(9, Math.max(0, prio));
    }

    const maxH = Number.parseFloat($('batchMaxHours').value);
    if (Number.isFinite(maxH) && maxH > 0) {
      payload.max_hours = Math.min(336, maxH);
    }

    const excl = parseLines($('batchExclude').value);
    if (excl.length) payload.exclude_hosts = excl;

    const headers = {};
    document.querySelectorAll('#headersContainer .kv-row').forEach((r) => {
      const k = r.querySelector('.h-key').value.trim();
      const v = r.querySelector('.h-val').value.trim();
      if (k) headers[k] = v;
    });
    if (Object.keys(headers).length) payload.headers = headers;

    return payload;
  }

  function updateBatchPreview() {
    const mode = $('batchMode').value;
    if (mode === 'urls') {
      $('batchTargets').placeholder = 'https://example.com/package.json\nhttps://example.com/app.js';
    } else if (mode === 'alive_hosts') {
      $('batchTargets').placeholder = 'https://app.example.com\nhttps://api.example.com';
    } else {
      $('batchTargets').placeholder = 'example.com\ntarget2.com';
    }

    const targets = parseLines($('batchTargets').value);
    $('targetCountText').textContent = `${targets.length}`;

    const payload = buildBatchPayload();
    if (!payload) {
      $('batchPreviewBox').textContent = 'Invalid JSON in raw payload editor.';
      return;
    }

    if (!$('batchRawToggle').checked) {
      $('batchRawInput').value = JSON.stringify(payload, null, 2);
    }

    $('batchPreviewBox').textContent =
      state.previewMode === 'json'
        ? JSON.stringify(payload, null, 2)
        : buildCurl('POST', `/${state.config.prefix}/batch-request`, payload, true);
  }

  async function submitBatch(e) {
    e.preventDefault();
    const payload = buildBatchPayload();
    if (!payload) {
      $('batchRespBox').textContent = 'Error: Invalid JSON payload.';
      return;
    }
    if (!Array.isArray(payload.targets) || payload.targets.length === 0) {
      $('batchRespBox').textContent = 'Error: Provide at least one target.';
      $('batchTargets').focus();
      return;
    }

    $('submitBatchBtn').disabled = true;
    $('batchRespStatus').textContent = 'Sending...';
    try {
      const res = await apiFetch('POST', `/${state.config.prefix}/batch-request`, { body: payload, auth: true });
      $('batchRespStatus').textContent = `HTTP ${res.status} (${res.ms}ms)`;
      $('batchRespStatus').style.color = res.ok ? 'var(--ok)' : 'var(--danger)';
      $('batchRespBox').textContent = res.json ? JSON.stringify(res.json, null, 2) : res.text;

      if (res.ok && res.json?.batch_id) {
        $('batchRespMonitorBtn').hidden = false;
        $('batchRespMonitorBtn').dataset.batchId = res.json.batch_id;
        state.batchHistory.unshift({
          batch_id: res.json.batch_id,
          count: res.json.count ?? payload.targets.length,
          mode: payload.mode,
          targets: payload.targets.slice(0, 10),
          payload,
          at: new Date().toLocaleTimeString(),
        });
        if (state.batchHistory.length > 20) state.batchHistory.length = 20;
        saveStore(STORE_BATCHES, state.batchHistory);
        renderBatchHistory();
        fetchStatus();
      } else {
        $('batchRespMonitorBtn').hidden = true;
      }
    } catch (err) {
      $('batchRespStatus').textContent = 'Network Error';
      $('batchRespStatus').style.color = 'var(--danger)';
      $('batchRespBox').textContent = err.message;
    } finally {
      $('submitBatchBtn').disabled = false;
    }
  }

  function renderBatchHistory() {
    const box = $('batchHistoryBox');
    if (state.batchHistory.length === 0) {
      box.innerHTML = '<div class="muted">None yet.</div>';
      return;
    }
    box.innerHTML = state.batchHistory
      .map(
        (b, i) => `
        <div class="history-row mono">
          <div>
            <strong>${esc(b.batch_id.slice(0, 16))}…</strong>
            <span class="tag">${esc(b.mode)} · ${b.count}</span>
            <span class="muted">${esc(b.at)}</span>
          </div>
          <div class="row-gap">
            <button type="button" class="btn btn-sm" data-filter-batch="${esc(b.batch_id)}">Status</button>
            <button type="button" class="btn btn-sm" data-stream-batch="${esc(b.batch_id)}">Results</button>
            <button type="button" class="btn btn-sm btn-ghost" data-load-batch="${i}">Load</button>
          </div>
        </div>
      `
      )
      .join('');
  }

  // =========================================================================
  // 4. Results Tab (GET /<prefix>/batch-get — NDJSON streaming)
  // =========================================================================
  function buildBatchGetPath() {
    const scope = $('resScopeType').value;
    const val = $('resScopeVal').value.trim();
    const only = $('resOnly').value;
    const params = new URLSearchParams();
    if (scope !== 'all' && val) params.set(scope, val);
    if (only && only !== 'all') params.set('only', only);
    const qs = params.toString();
    return `/${state.config.prefix}/batch-get${qs ? `?${qs}` : ''}`;
  }

  function updateScopeSuggestions() {
    const scope = $('resScopeType').value;
    const dl = $('resScopeSuggestions');
    const set = new Set();
    const d = state.statusData;
    const all = d ? [...(d.running || []), ...(d.left || []), ...(d.done || []), ...(d.failed || [])] : [];
    const allScans = new Set();
    const allBatches = new Set();
    all.forEach((s) => {
      if (s.scan_id) allScans.add(s.scan_id);
      if (s.batch_id) allBatches.add(s.batch_id);
    });
    state.batchHistory.forEach((b) => b.batch_id && allBatches.add(b.batch_id));

    $('delScanSuggestions').innerHTML = [...allScans].map((v) => `<option value="${esc(v)}"></option>`).join('');
    $('delBatchSuggestions').innerHTML = [...allBatches].map((v) => `<option value="${esc(v)}"></option>`).join('');

    if (scope === 'batch_id') {
      allBatches.forEach((v) => set.add(v));
    } else if (scope === 'target') {
      all.forEach((s) => s.target && set.add(s.target));
    } else if (scope === 'scan_id') {
      allScans.forEach((v) => set.add(v));
    }
    dl.innerHTML = [...set].map((v) => `<option value="${esc(v)}"></option>`).join('');
  }

  function normalizeRow(raw, only) {
    if (only === 'failures') {
      return {
        _raw: raw,
        _failure: true,
        endpoint: raw.endpoint || raw.url || raw.sourceEndpoint || '—',
        stage: raw.stage || raw.phase || 'failure',
        statusCode: raw.status_code ?? raw.statusCode ?? raw.status ?? '—',
        error: raw.error || raw.reason || raw.message || JSON.stringify(raw),
        target: raw.target || '—',
        scan_id: raw.scan_id || '—',
      };
    }
    const vulns = Array.isArray(raw.vulnerabilities) ? raw.vulnerabilities : [];
    const exploitCount = vulns.reduce((a, v) => a + (Array.isArray(v.exploitDbIds) ? v.exploitDbIds.length : 0), 0);
    const maxEpss = vulns.reduce((m, v) => Math.max(m, Number(v.epss || 0)), 0);
    const isPublic = typeof raw.isPublic === 'boolean' ? raw.isPublic : only !== 'private';

    return {
      _raw: raw,
      _failure: false,
      dependency: raw.dependency || raw.package || raw.name || '(unknown)',
      version: raw.version || '',
      ecosystem: raw.ecosystem || 'unknown',
      type: raw.type || '',
      sourceEndpoint: raw.sourceEndpoint || raw.endpoint || raw.url || '',
      isPublic,
      classification: raw.classification || (isPublic ? 'PUBLIC' : 'PRIVATE'),
      riskScore: Number(raw.riskScore ?? 0),
      riskTier: String(raw.riskTier || 'INFO').toUpperCase(),
      riskReason: raw.riskReason || '',
      evidence: Array.isArray(raw.evidence) ? raw.evidence : [],
      vulnerabilities: vulns,
      exploitCount,
      maxEpss,
      target: raw.target || '',
      scan_id: raw.scan_id || '',
    };
  }

  async function streamResults() {
    if (state.streamAbort) state.streamAbort.abort();

    const scope = $('resScopeType').value;
    const val = $('resScopeVal').value.trim();
    const only = $('resOnly').value;
    if (scope !== 'all' && !val) {
      $('resScopeVal').focus();
      return;
    }

    const path = buildBatchGetPath();
    const curl = buildCurl('GET', path, null, true);

    const ctrl = new AbortController();
    state.streamAbort = ctrl;
    state.resultsRaw = [];
    state.resultsRawText = '';
    state.resultsOnly = only;
    state.expandedFindingIdx = null;

    $('conflictNotice').hidden = true;
    $('streamMetaBar').hidden = false;
    $('streamStatusMsg').textContent = `Streaming ${path} ...`;
    $('streamBtn').disabled = true;
    $('abortStreamBtn').hidden = false;

    const t0 = performance.now();
    try {
      const headers = {};
      if (state.config.apiKey) headers['X-API-Key'] = state.config.apiKey;
      const url = buildFetchTarget(path, headers);
      const resp = await fetch(url, { method: 'GET', headers, signal: ctrl.signal });
      const ms = Math.round(performance.now() - t0);

      if (resp.status === 409) {
        const text = await resp.text();
        logRequest({ method: 'GET', path, status: 409, ok: false, ms, size: text.length, curl, bodyText: text });
        let detail = text;
        try {
          const j = JSON.parse(text);
          detail = j.detail || j.error || j.message || text;
        } catch {}
        $('conflictText').textContent = `409 Conflict: ${detail || 'Scan is still queued or running. Wait until finished or use only=failures.'}`;
        $('conflictNotice').hidden = false;
        $('streamStatusMsg').textContent = `HTTP 409 Conflict (${ms}ms)`;
        renderResults();
        return;
      }

      if (!resp.ok) {
        const text = await resp.text();
        logRequest({ method: 'GET', path, status: resp.status, ok: false, ms, size: text.length, curl, bodyText: text });
        $('streamStatusMsg').textContent = `HTTP ${resp.status} ${resp.statusText}: ${text.slice(0, 200)}`;
        renderResults();
        return;
      }

      const rows = [];
      let rawChunks = '';
      let bytes = 0;

      if (resp.body && resp.body.getReader) {
        const reader = resp.body.getReader();
        const dec = new TextDecoder('utf-8');
        let buf = '';
        let lastUpdate = performance.now();

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          bytes += value.byteLength;
          const chunk = dec.decode(value, { stream: true });
          rawChunks += chunk;
          buf += chunk;
          const lines = buf.split('\n');
          buf = lines.pop() ?? '';
          for (const ln of lines) {
            const t = ln.trim();
            if (!t) continue;
            try {
              rows.push(normalizeRow(JSON.parse(t), only));
            } catch {}
          }
          if (performance.now() - lastUpdate > 150) {
            $('streamStatusMsg').textContent = `Streaming... ${rows.length} records (${fmtBytes(bytes)})`;
            lastUpdate = performance.now();
          }
        }
        const tail = dec.decode();
        rawChunks += tail;
        buf += tail;
        for (const ln of buf.split('\n')) {
          const t = ln.trim();
          if (!t) continue;
          try {
            rows.push(normalizeRow(JSON.parse(t), only));
          } catch {}
        }
      } else {
        rawChunks = await resp.text();
        bytes = rawChunks.length;
        for (const ln of rawChunks.split('\n')) {
          const t = ln.trim();
          if (!t) continue;
          try {
            rows.push(normalizeRow(JSON.parse(t), only));
          } catch {}
        }
      }

      const totalMs = Math.round(performance.now() - t0);
      state.resultsRaw = rows;
      state.resultsRawText = rawChunks;
      $('resRawBox').textContent = rawChunks || '(empty response)';
      $('streamStatusMsg').textContent = `HTTP 200 · ${rows.length} records · ${fmtBytes(bytes)} · ${totalMs}ms`;
      $('tabResultsCount').textContent = String(rows.length);

      logRequest({ method: 'GET', path, status: 200, ok: true, ms: totalMs, size: bytes, curl, bodyText: rawChunks.slice(0, 4000) });

      populateResultFacets(rows);
      renderResults();
    } catch (err) {
      if (err?.name === 'AbortError') {
        $('streamStatusMsg').textContent = 'Stream aborted.';
      } else {
        $('streamStatusMsg').textContent = `Error: ${err.message}`;
      }
    } finally {
      state.streamAbort = null;
      $('streamBtn').disabled = false;
      $('abortStreamBtn').hidden = true;
    }
  }

  function populateResultFacets(rows) {
    const ecos = new Set();
    const targets = new Set();
    rows.forEach((r) => {
      if (r.ecosystem) ecos.add(r.ecosystem);
      if (r.target && r.target !== '—') targets.add(r.target);
    });
    const ecoSel = $('resEcoFilter');
    ecoSel.innerHTML = '<option value="">All Ecosystems</option>' + [...ecos].sort().map((e) => `<option value="${esc(e)}">${esc(e)}</option>`).join('');
    const tgtSel = $('resTargetFilter');
    tgtSel.innerHTML = '<option value="">All Targets</option>' + [...targets].sort().map((t) => `<option value="${esc(t)}">${esc(t)}</option>`).join('');
  }

  function getFilteredResults() {
    const q = $('resSearch').value.trim().toLowerCase();
    const tier = $('resTierFilter').value;
    const vis = $('resVisFilter').value;
    const eco = $('resEcoFilter').value;
    const tgt = $('resTargetFilter').value;
    const hasExp = $('resHasExploit').checked;
    const hasVuln = $('resHasVuln').checked;
    const sort = $('resSort').value;

    const out = state.resultsRaw.filter((r) => {
      if (r._failure) {
        if (tgt && r.target !== tgt) return false;
        if (q && !`${r.endpoint} ${r.stage} ${r.statusCode} ${r.error} ${r.target} ${r.scan_id}`.toLowerCase().includes(q)) return false;
        return true;
      }
      if (tier && r.riskTier !== tier) return false;
      if (vis === 'private' && r.isPublic) return false;
      if (vis === 'public' && !r.isPublic) return false;
      if (eco && r.ecosystem !== eco) return false;
      if (tgt && r.target !== tgt) return false;
      if (hasExp && r.exploitCount === 0) return false;
      if (hasVuln && r.vulnerabilities.length === 0) return false;
      if (q) {
        const vtxt = r.vulnerabilities.map((v) => `${v.id || ''} ${(v.aliases || []).join(' ')} ${v.summary || ''}`).join(' ');
        const hay = `${r.dependency} ${r.version} ${r.ecosystem} ${r.classification} ${r.target} ${r.sourceEndpoint} ${r.riskReason} ${vtxt}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    if (state.resultsOnly !== 'failures') {
      out.sort((a, b) => {
        if (sort === 'riskDesc') return b.riskScore - a.riskScore || b.maxEpss - a.maxEpss;
        if (sort === 'epssDesc') return b.maxEpss - a.maxEpss || b.riskScore - a.riskScore;
        if (sort === 'vulnDesc') return b.vulnerabilities.length - a.vulnerabilities.length || b.riskScore - a.riskScore;
        if (sort === 'nameAsc') return a.dependency.localeCompare(b.dependency);
        return 0;
      });
    }
    return out;
  }

  function tierTagClass(tier) {
    const t = String(tier || '').toUpperCase();
    if (t === 'CRITICAL') return 'crit';
    if (t === 'HIGH') return 'high';
    if (t === 'MEDIUM') return 'med';
    if (t === 'LOW') return 'low';
    return 'info';
  }

  function renderResults() {
    const filtered = getFilteredResults();
    const total = state.resultsRaw.length;
    $('resRowCount').textContent = `${filtered.length} / ${total} rows`;

    const thead = $('resThead');
    const tbody = $('resTbody');

    if (state.resultsOnly === 'failures') {
      thead.innerHTML = '<tr><th>Stage / Code</th><th>Endpoint</th><th>Error</th><th>Target</th><th>Scan ID</th></tr>';
      if (filtered.length === 0) {
        tbody.innerHTML = `<tr><td colspan="5" class="empty-cell">${total === 0 ? 'No failures returned.' : 'No matching failures.'}</td></tr>`;
        return;
      }
      tbody.innerHTML = filtered
        .map((r, i) => {
          const open = state.expandedFindingIdx === i;
          return `
            <tr class="clickable" data-res-idx="${i}">
              <td class="mono"><span class="tag crit">${esc(r.stage)}</span> ${r.statusCode !== '—' ? `<span class="tag">${esc(r.statusCode)}</span>` : ''}</td>
              <td class="mono">${esc(r.endpoint)}</td>
              <td>${esc(r.error)}</td>
              <td class="mono">${esc(r.target)}</td>
              <td class="mono muted">${esc(r.scan_id)}</td>
            </tr>
            ${open ? `<tr class="detail-row"><td colspan="5"><pre class="code-box mono">${esc(JSON.stringify(r._raw, null, 2))}</pre></td></tr>` : ''}
          `;
        })
        .join('');
      return;
    }

    thead.innerHTML = '<tr><th>Risk</th><th>Dependency / Package</th><th>Ecosystem</th><th>Classification</th><th>Target & Endpoint</th><th>Vulns / Exploit-DB / EPSS</th></tr>';
    if (filtered.length === 0) {
      tbody.innerHTML = `<tr><td colspan="6" class="empty-cell">${total === 0 ? 'Click <strong>Stream</strong> to fetch results from <code>GET /&lt;prefix&gt;/batch-get</code>.' : 'No findings match the current filters.'}</td></tr>`;
      return;
    }

    tbody.innerHTML = filtered
      .map((r, i) => {
        const open = state.expandedFindingIdx === i;
        const vulnCell =
          r.vulnerabilities.length === 0
            ? '<span class="muted">None</span>'
            : `<span class="tag crit">${r.vulnerabilities.length} vuln(s)</span>` +
              (r.exploitCount > 0 ? ` <span class="tag crit">Exploit-DB (${r.exploitCount})</span>` : '') +
              (r.maxEpss > 0 ? ` <span class="tag med">EPSS ${(r.maxEpss * 100).toFixed(1)}%</span>` : '');

        return `
          <tr class="clickable" data-res-idx="${i}">
            <td class="mono">
              <strong>${esc(r.riskScore)}</strong>
              <span class="tag ${tierTagClass(r.riskTier)}">${esc(r.riskTier)}</span>
            </td>
            <td class="mono">
              <strong>${esc(r.dependency)}</strong>${r.version ? ` <span class="muted">${esc(r.version)}</span>` : ''}
            </td>
            <td class="mono">${esc(r.ecosystem)}</td>
            <td class="mono">
              <span class="tag ${r.isPublic ? '' : 'priv'}">${r.isPublic ? 'PUBLIC' : 'PRIVATE'}</span>
              <div class="muted" style="margin-top:3px;">${esc(r.classification)}</div>
            </td>
            <td class="mono">
              <div><strong>${esc(r.target || '—')}</strong></div>
              <div class="muted" style="word-break:break-all;">${esc(r.sourceEndpoint || '—')}</div>
            </td>
            <td class="mono">${vulnCell}</td>
          </tr>
          ${open ? `<tr class="detail-row"><td colspan="6">${renderFindingDetail(r)}</td></tr>` : ''}
        `;
      })
      .join('');
  }

  function renderFindingDetail(r) {
    const epLink = safeUrl(r.sourceEndpoint);
    const vulnsHtml =
      r.vulnerabilities.length === 0
        ? ''
        : `
          <div style="margin-bottom:12px;">
            <strong style="display:block;margin-bottom:6px;">Vulnerabilities (${r.vulnerabilities.length})</strong>
            ${r.vulnerabilities
              .map((v) => {
                const ghsa = v.id && v.id.startsWith('GHSA-') ? `https://github.com/advisories/${encodeURIComponent(v.id)}` : null;
                const aliases = (v.aliases || [])
                  .map((a) =>
                    /^CVE-/i.test(a)
                      ? `<a href="https://nvd.nist.gov/vuln/detail/${encodeURIComponent(a)}" target="_blank" rel="noopener noreferrer" class="tag info">${esc(a)} ↗</a>`
                      : `<span class="tag">${esc(a)}</span>`
                  )
                  .join(' ');
                const exploits = (v.exploitDbUrls || [])
                  .map((u, idx) => {
                    const clean = safeUrl(u);
                    const id = v.exploitDbIds?.[idx] ? `#${v.exploitDbIds[idx]}` : '';
                    return clean ? `<a href="${clean}" target="_blank" rel="noopener noreferrer" class="tag crit">Exploit-DB ${esc(id)} ↗</a>` : '';
                  })
                  .join(' ');
                return `
                  <div class="vuln-box">
                    <div class="row-gap" style="margin-bottom:4px;">
                      ${ghsa ? `<a href="${ghsa}" target="_blank" rel="noopener noreferrer" class="mono"><strong>${esc(v.id)} ↗</strong></a>` : `<strong class="mono">${esc(v.id || 'Advisory')}</strong>`}
                      <span class="tag ${tierTagClass(v.severity)}">${esc(v.severity || 'UNKNOWN')}</span>
                      ${v.epss ? `<span class="mono muted">EPSS: ${(v.epss * 100).toFixed(2)}% (p${((v.epssPercentile || 0) * 100).toFixed(1)})</span>` : ''}
                    </div>
                    <div style="margin-bottom:6px;">${esc(v.summary || '')}</div>
                    <div class="row-gap">${aliases} ${exploits}</div>
                  </div>
                `;
              })
              .join('')}
          </div>
        `;

    return `
      ${r.riskReason ? `<div style="margin-bottom:10px;"><strong>Risk Reason:</strong> ${esc(r.riskReason)}</div>` : ''}
      <div class="detail-grid mono">
        <div class="detail-kv"><div class="k">Source Endpoint</div><div class="v">${epLink ? `<a href="${epLink}" target="_blank" rel="noopener noreferrer">${esc(r.sourceEndpoint)} ↗</a>` : esc(r.sourceEndpoint || '—')}</div></div>
        <div class="detail-kv"><div class="k">Scan ID</div><div class="v">${esc(r.scan_id || '—')}</div></div>
        <div class="detail-kv"><div class="k">Type / Evidence</div><div class="v">${esc(r.type || '—')} ${r.evidence.length ? `· [${r.evidence.map(esc).join(', ')}]` : ''}</div></div>
      </div>
      ${vulnsHtml}
      <details>
        <summary class="link-btn">Raw JSON</summary>
        <pre class="code-box mono" style="margin-top:8px;">${esc(JSON.stringify(r._raw, null, 2))}</pre>
      </details>
    `;
  }

  function exportResults(fmt) {
    const rows = getFilteredResults();
    if (!rows.length) return;
    const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    let content = '';
    let mime = 'text/plain;charset=utf-8';
    let ext = fmt;

    if (fmt === 'jsonl') {
      content = rows.map((r) => JSON.stringify(r._raw)).join('\n') + '\n';
      mime = 'application/x-ndjson;charset=utf-8';
    } else if (fmt === 'json') {
      content = JSON.stringify(rows.map((r) => r._raw), null, 2);
      mime = 'application/json;charset=utf-8';
    } else if (fmt === 'csv') {
      const q = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
      if (state.resultsOnly === 'failures') {
        content = 'stage,status_code,endpoint,error,target,scan_id\n' + rows.map((r) => [r.stage, r.statusCode, r.endpoint, r.error, r.target, r.scan_id].map(q).join(',')).join('\n');
      } else {
        content =
          'riskTier,riskScore,dependency,version,ecosystem,isPublic,classification,target,sourceEndpoint,riskReason,scan_id\n' +
          rows.map((r) => [r.riskTier, r.riskScore, r.dependency, r.version, r.ecosystem, r.isPublic, r.classification, r.target, r.sourceEndpoint, r.riskReason, r.scan_id].map(q).join(',')).join('\n');
      }
      mime = 'text/csv;charset=utf-8';
    } else if (fmt === 'md') {
      const lines = [`# Module Finder Results (${state.resultsOnly})`, '', `| Tier | Score | Package | Ecosystem | Classification | Target | Endpoint |`, `|---|---:|---|---|---|---|---|`];
      rows.forEach((r) => {
        if (r._failure) return;
        lines.push(`| ${r.riskTier} | ${r.riskScore} | \`${r.dependency}\` | ${r.ecosystem} | \`${r.classification}\` | \`${r.target}\` | ${r.sourceEndpoint} |`);
      });
      content = lines.join('\n') + '\n';
      mime = 'text/markdown;charset=utf-8';
    }

    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([content], { type: mime }));
    a.download = `module-finder-${state.resultsOnly}-${ts}.${ext}`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1500);
  }

  // =========================================================================
  // 5. Delete Tab (DELETE /<prefix>/delete)
  // =========================================================================
  function deletePath() {
    const p = new URLSearchParams();
    const scanId = $('delScanId')?.value.trim();
    const batchId = $('delBatchId')?.value.trim();
    if (scanId) p.set('scan_id', scanId);
    if (batchId) p.set('batch_id', batchId);
    if ($('delIncludeCache').checked) p.set('include_cache', 'true');
    if ($('delForce').checked) p.set('force', 'true');
    const qs = p.toString();
    return `/${state.config.prefix}/delete${qs ? `?${qs}` : ''}`;
  }

  function updateDeletePreview() {
    const force = $('delForce').checked;
    $('delForceConfirmWrap').hidden = !force;
    $('runDeleteBtn').disabled = force && !$('delForceConfirm').checked;
    $('deleteCurlPreview').textContent = buildCurl('DELETE', deletePath(), null, true);
  }

  async function runDelete() {
    $('runDeleteBtn').disabled = true;
    $('deleteRespStatus').textContent = 'Sending...';
    try {
      const res = await apiFetch('DELETE', deletePath(), { auth: true });
      $('deleteRespStatus').textContent = `HTTP ${res.status} (${res.ms}ms)`;
      $('deleteRespStatus').style.color = res.ok ? 'var(--ok)' : 'var(--danger)';
      $('deleteRespBox').textContent = res.json ? JSON.stringify(res.json, null, 2) : res.text;
      if (res.ok && res.json) {
        const d = res.json;
        $('deleteSummary').hidden = false;
        $('deleteSummary').innerHTML = `
          <span>deleted_scans: <strong>${esc(d.deleted_scans ?? 0)}</strong></span>
          <span>skipped_running: <strong>${esc(d.skipped_running ?? 0)}</strong></span>
          <span>cache_cleared: <strong>${esc(String(!!d.cache_cleared))}</strong></span>
          <span>freed: <strong>${esc(d.freed_mb ?? 0)} MB</strong> (${esc(d.freed_bytes ?? 0)} B)</span>
        `;
        $('delForceConfirm').checked = false;
        fetchStatus();
      }
    } catch (err) {
      $('deleteRespStatus').textContent = 'Network Error';
      $('deleteRespStatus').style.color = 'var(--danger)';
      $('deleteRespBox').textContent = err.message;
    } finally {
      updateDeletePreview();
    }
  }

  // =========================================================================
  // 6. Request Log Tab
  // =========================================================================
  function renderLogs() {
    const tb = $('logsTbody');
    if (state.logs.length === 0) {
      tb.innerHTML = '<tr><td colspan="7" class="empty-cell">No requests recorded yet.</td></tr>';
      return;
    }
    tb.innerHTML = state.logs
      .map((l) => {
        const open = state.expandedLogId === l.id;
        return `
          <tr class="clickable" data-log-id="${esc(l.id)}">
            <td class="mono muted">${esc(l.time)}</td>
            <td class="mono"><strong>${esc(l.method)}</strong></td>
            <td class="mono">${esc(l.path)}</td>
            <td class="mono"><span class="tag ${l.ok ? 'ok' : 'crit'}">${esc(l.status)}</span></td>
            <td class="mono muted">${l.ms}ms</td>
            <td class="mono muted">${fmtBytes(l.size)}</td>
            <td><button type="button" class="btn btn-sm btn-ghost" data-copy-log="${esc(l.id)}">Copy cURL</button></td>
          </tr>
          ${open ? `<tr class="detail-row"><td colspan="7"><pre class="code-box mono">${esc(l.bodyText || '(empty)')}</pre></td></tr>` : ''}
        `;
      })
      .join('');
  }

  // =========================================================================
  // Tabs, Polling & Event Wiring
  // =========================================================================
  function switchTab(name) {
    state.activeTab = name;
    document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === name));
    document.querySelectorAll('.panel-view').forEach((p) => p.classList.toggle('active', p.id === `tab-${name}`));
    if (name === 'logs') renderLogs();
    if (name === 'results') updateScopeSuggestions();
    if (name === 'batch') updateBatchPreview();
    if (name === 'delete') updateDeletePreview();
  }

  function startPolling() {
    if (state.pollTimer) clearInterval(state.pollTimer);
    state.pollTimer = null;
    if (state.pollMs > 0) {
      state.pollTimer = setInterval(() => {
        if (!document.hidden) fetchStatus();
      }, state.pollMs);
    }
  }

  function wireEvents() {
    // Top connection inputs
    ['cfgBaseUrl', 'cfgPrefix', 'cfgApiKey', 'cfgMaxScans'].forEach((id) => {
      $(id).addEventListener('change', () => {
        saveConfigFromBar();
        checkHealth().then((ok) => ok && fetchStatus());
      });
      $(id).addEventListener('input', saveConfigFromBar);
    });

    $('healthCheckBtn').addEventListener('click', checkHealth);
    $('retryHealthBtn').addEventListener('click', () => checkHealth().then((ok) => ok && fetchStatus()));
    $('useSameOriginBtn').addEventListener('click', () => {
      $('cfgBaseUrl').value = '';
      saveConfigFromBar();
      checkHealth().then((ok) => ok && fetchStatus());
    });
    $('pollIntervalSelect').addEventListener('change', (e) => {
      state.pollMs = Number(e.target.value) || 0;
      startPolling();
    });
    $('refreshBtn').addEventListener('click', () => {
      checkHealth();
      fetchStatus();
    });

    // Tabs
    document.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => switchTab(t.dataset.tab)));

    // Status tab
    $('statusBatchSelect').addEventListener('change', (e) => {
      state.statusBatchId = e.target.value;
      $('statusBatchInput').value = state.statusBatchId;
      fetchStatus();
    });
    $('statusFilterApplyBtn').addEventListener('click', () => {
      state.statusBatchId = $('statusBatchInput').value.trim();
      fetchStatus();
    });
    $('statusLimitInput').addEventListener('change', fetchStatus);
    $('statusBatchInput').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        state.statusBatchId = e.target.value.trim();
        fetchStatus();
      }
    });
    $('statusFilterClearBtn').addEventListener('click', () => {
      state.statusBatchId = '';
      $('statusBatchInput').value = '';
      fetchStatus();
    });
    $('statusRawToggle').addEventListener('change', (e) => {
      $('statusRawJson').hidden = !e.target.checked;
    });
    $('copyStatusCurlBtn').addEventListener('click', (e) => {
      copyToClipboard(buildCurl('GET', statusPath(), null, true), e.currentTarget);
    });
    $('streamAllDoneBtn').addEventListener('click', () => {
      $('resScopeType').value = 'all';
      $('resScopeValWrap').hidden = true;
      $('resOnly').value = 'all';
      switchTab('results');
      streamResults();
    });
    $('streamAllPrivateBtn').addEventListener('click', () => {
      $('resScopeType').value = 'all';
      $('resScopeValWrap').hidden = true;
      $('resOnly').value = 'private';
      switchTab('results');
      streamResults();
    });

    // Batch Request tab
    $('batchMode').addEventListener('change', updateBatchPreview);
    $('batchProfile').addEventListener('change', updateBatchPreview);
    $('batchPriority').addEventListener('input', updateBatchPreview);
    $('batchMaxHours').addEventListener('input', updateBatchPreview);
    document.querySelectorAll('#parsersCheckboxes input[type="checkbox"]').forEach((cb) => {
      cb.addEventListener('change', updateBatchPreview);
    });
    $('batchTargets').addEventListener('input', updateBatchPreview);
    $('batchExclude').addEventListener('input', updateBatchPreview);
    $('dedupeTargetsBtn').addEventListener('click', () => {
      $('batchTargets').value = [...new Set(parseLines($('batchTargets').value))].join('\n');
      updateBatchPreview();
    });
    $('targetsFileInput').addEventListener('change', async (e) => {
      const f = e.target.files?.[0];
      if (!f) return;
      const txt = (await f.text()).trim();
      const cur = $('batchTargets').value.trim();
      $('batchTargets').value = cur ? `${cur}\n${txt}` : txt;
      e.target.value = '';
      updateBatchPreview();
    });
    $('addHeaderBtn').addEventListener('click', () => addHeaderRow());
    $('addBountyHeaderBtn').addEventListener('click', () => addHeaderRow('X-Bug-Bounty', 'researcher-handle'));
    $('batchRawToggle').addEventListener('change', (e) => {
      $('batchRawInput').hidden = !e.target.checked;
      updateBatchPreview();
    });
    $('batchRawInput').addEventListener('input', updateBatchPreview);
    $('loadSampleBtn').addEventListener('click', () => {
      if ($('batchMode').value === 'urls') {
        $('batchTargets').value = 'https://example.com/package.json\nhttps://example.com/app.js';
      } else if ($('batchMode').value === 'alive_hosts') {
        $('batchTargets').value = 'https://app.example.com\nhttps://api.example.com';
      } else {
        $('batchTargets').value = 'example.com\ntarget2.com';
        $('batchProfile').value = 'standard';
        $('batchExclude').value = '*.staging.example.com';
        $('headersContainer').innerHTML = '';
        addHeaderRow('X-Bug-Bounty', 'researcher-handle');
      }
      updateBatchPreview();
    });
    $('clearBatchFormBtn').addEventListener('click', () => {
      $('batchTargets').value = '';
      $('batchExclude').value = '';
      $('batchPriority').value = '0';
      $('batchMaxHours').value = '';
      document.querySelectorAll('#parsersCheckboxes input[type="checkbox"]').forEach((cb) => {
        cb.checked = false;
      });
      $('headersContainer').innerHTML = '';
      $('batchRawToggle').checked = false;
      $('batchRawInput').hidden = true;
      updateBatchPreview();
    });
    document.querySelectorAll('[data-preview]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.previewMode = btn.dataset.preview;
        document.querySelectorAll('[data-preview]').forEach((b) => b.classList.toggle('active-toggle', b === btn));
        updateBatchPreview();
      });
    });
    $('copyBatchCurlBtn').addEventListener('click', (e) => {
      const p = buildBatchPayload();
      if (p) copyToClipboard(buildCurl('POST', `/${state.config.prefix}/batch-request`, p, true), e.currentTarget);
    });
    $('batchForm').addEventListener('submit', submitBatch);
    $('batchRespMonitorBtn').addEventListener('click', (e) => {
      state.statusBatchId = e.currentTarget.dataset.batchId || '';
      $('statusBatchInput').value = state.statusBatchId;
      switchTab('status');
      fetchStatus();
    });
    $('clearHistoryBtn').addEventListener('click', () => {
      state.batchHistory = [];
      saveStore(STORE_BATCHES, []);
      renderBatchHistory();
    });

    // Results tab
    $('resScopeType').addEventListener('change', (e) => {
      const v = e.target.value;
      $('resScopeValWrap').hidden = v === 'all';
      $('resScopeValLabel').textContent = v;
      $('resScopeVal').value = '';
      updateScopeSuggestions();
    });
    $('streamBtn').addEventListener('click', streamResults);
    $('abortStreamBtn').addEventListener('click', () => state.streamAbort?.abort());
    $('copyGetCurlBtn').addEventListener('click', (e) => {
      copyToClipboard(buildCurl('GET', buildBatchGetPath(), null, true), e.currentTarget);
    });
    $('exportSelect').addEventListener('change', (e) => {
      if (e.target.value) {
        exportResults(e.target.value);
        e.target.value = '';
      }
    });
    $('resRawToggle').addEventListener('change', (e) => {
      $('resRawBox').hidden = !e.target.checked;
    });
    $('conflictFailuresBtn').addEventListener('click', () => {
      $('resOnly').value = 'failures';
      streamResults();
    });
    $('conflictStatusBtn').addEventListener('click', () => switchTab('status'));

    ['resSearch', 'resTierFilter', 'resVisFilter', 'resEcoFilter', 'resTargetFilter', 'resSort', 'resHasExploit', 'resHasVuln'].forEach((id) => {
      const el = $(id);
      el.addEventListener(el.type === 'text' ? 'input' : 'change', () => {
        state.expandedFindingIdx = null;
        renderResults();
      });
    });
    $('resResetFiltersBtn').addEventListener('click', () => {
      $('resSearch').value = '';
      $('resTierFilter').value = '';
      $('resVisFilter').value = '';
      $('resEcoFilter').value = '';
      $('resTargetFilter').value = '';
      $('resSort').value = 'riskDesc';
      $('resHasExploit').checked = false;
      $('resHasVuln').checked = false;
      state.expandedFindingIdx = null;
      renderResults();
    });

    // Delete tab
    ['delIncludeCache', 'delForce', 'delForceConfirm'].forEach((id) => $(id).addEventListener('change', updateDeletePreview));
    ['delScanId', 'delBatchId'].forEach((id) => $(id).addEventListener('input', updateDeletePreview));
    $('runDeleteBtn').addEventListener('click', runDelete);
    $('copyDeleteCurlBtn').addEventListener('click', (e) => {
      copyToClipboard(buildCurl('DELETE', deletePath(), null, true), e.currentTarget);
    });

    // Logs tab
    $('clearLogsBtn').addEventListener('click', () => {
      state.logs = [];
      $('tabLogsCount').textContent = '0';
      renderLogs();
    });

    // Delegated clicks
    document.addEventListener('click', (e) => {
      const copyEl = e.target.closest('[data-copy]');
      if (copyEl) {
        e.stopPropagation();
        return copyToClipboard(copyEl.dataset.copy, copyEl);
      }

      const batchEl = e.target.closest('[data-filter-batch]');
      if (batchEl) {
        e.stopPropagation();
        state.statusBatchId = batchEl.dataset.filterBatch;
        $('statusBatchInput').value = state.statusBatchId;
        switchTab('status');
        return fetchStatus();
      }

      const scanStreamEl = e.target.closest('[data-stream-scan]');
      if (scanStreamEl) {
        e.stopPropagation();
        $('resScopeType').value = 'scan_id';
        $('resScopeValWrap').hidden = false;
        $('resScopeValLabel').textContent = 'scan_id';
        $('resScopeVal').value = scanStreamEl.dataset.streamScan;
        $('resOnly').value = scanStreamEl.dataset.streamOnly || 'all';
        switchTab('results');
        return streamResults();
      }

      const batchStreamEl = e.target.closest('[data-stream-batch]');
      if (batchStreamEl) {
        e.stopPropagation();
        $('resScopeType').value = 'batch_id';
        $('resScopeValWrap').hidden = false;
        $('resScopeValLabel').textContent = 'batch_id';
        $('resScopeVal').value = batchStreamEl.dataset.streamBatch;
        $('resOnly').value = 'all';
        switchTab('results');
        return streamResults();
      }

      const reqEl = e.target.closest('[data-requeue-target]');
      if (reqEl) {
        e.stopPropagation();
        $('batchMode').value = reqEl.dataset.requeueMode || 'domain';
        $('batchTargets').value = reqEl.dataset.requeueTarget;
        updateBatchPreview();
        return switchTab('batch');
      }

      const delScanEl = e.target.closest('[data-delete-scan]');
      if (delScanEl) {
        e.stopPropagation();
        $('delScanId').value = delScanEl.dataset.deleteScan;
        $('delBatchId').value = '';
        updateDeletePreview();
        return switchTab('delete');
      }

      const loadBatchEl = e.target.closest('[data-load-batch]');
      if (loadBatchEl) {
        const b = state.batchHistory[Number(loadBatchEl.dataset.loadBatch)];
        if (b?.payload) {
          $('batchMode').value = b.payload.mode || 'domain';
          $('batchTargets').value = (b.payload.targets || []).join('\n');
          $('batchProfile').value = b.payload.profile || '';
          $('batchPriority').value = String(b.payload.priority ?? 0);
          $('batchMaxHours').value = b.payload.max_hours != null ? String(b.payload.max_hours) : '';
          const pSet = new Set(Array.isArray(b.payload.parsers) ? b.payload.parsers : []);
          document.querySelectorAll('#parsersCheckboxes input[type="checkbox"]').forEach((cb) => {
            cb.checked = pSet.has(cb.value);
          });
          $('batchExclude').value = (b.payload.exclude_hosts || []).join('\n');
          $('headersContainer').innerHTML = '';
          for (const [k, v] of Object.entries(b.payload.headers || {})) addHeaderRow(k, v);
          updateBatchPreview();
        }
        return;
      }

      const resRow = e.target.closest('tr[data-res-idx]');
      if (resRow) {
        const idx = Number(resRow.dataset.resIdx);
        state.expandedFindingIdx = state.expandedFindingIdx === idx ? null : idx;
        return renderResults();
      }

      const copyLogBtn = e.target.closest('[data-copy-log]');
      if (copyLogBtn) {
        e.stopPropagation();
        const item = state.logs.find((l) => l.id === copyLogBtn.dataset.copyLog);
        if (item) copyToClipboard(item.curl, copyLogBtn);
        return;
      }

      const logRow = e.target.closest('tr[data-log-id]');
      if (logRow) {
        const id = logRow.dataset.logId;
        state.expandedLogId = state.expandedLogId === id ? null : id;
        return renderLogs();
      }
    });

    // Keyboard shortcut: R to refresh status
    document.addEventListener('keydown', (e) => {
      if (
        e.key === 'r' &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        !['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)
      ) {
        fetchStatus();
      }
    });
  }

  async function detectProxy() {
    if (window.location.protocol !== 'http:' && window.location.protocol !== 'https:') {
      state.hasProxy = false;
      return;
    }
    try {
      const resp = await fetch('/__proxy_ping', { cache: 'no-store' });
      if (resp.ok) {
        const data = await resp.json();
        state.hasProxy = data?.proxy === true;
      }
    } catch {
      state.hasProxy = false;
    }
  }

  async function init() {
    syncConfigInputs();
    renderBatchHistory();
    wireEvents();
    await detectProxy();
    const ok = await checkHealth();
    if (ok) fetchStatus();
    startPolling();
  }

  document.addEventListener('DOMContentLoaded', init);
})();
