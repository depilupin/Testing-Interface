(() => {
  'use strict';

  const API_BASE_URL = 'http://127.0.0.1:8001';
  const DEFAULT_CONFIG = { prefix: 'localtest', apiKey: '12345', maxScans: 1 };
  const STORE_CFG = 'mf_ui_cfg_v6';
  const STORE_BATCHES = 'mf_ui_batches_v3';

  const $ = (id) => document.getElementById(id);

  const state = {
    config: loadConfig(),
    useSameOrigin: false,
    activeTab: 'scans',
    statusData: null,
    statusBatchId: '',
    pollMs: 2000,
    pollTimer: null,
    tickTimer: null,

    batchHistory: loadStore(STORE_BATCHES, []),
    resultsRaw: [],
    resultsOnly: 'all',
    expandedIdx: null,
    streamAbort: null,
  };

  // =========================================================================
  // Helpers
  // =========================================================================
  function loadStore(k, fb) {
    try {
      const v = localStorage.getItem(k);
      return v ? JSON.parse(v) : fb;
    } catch {
      return fb;
    }
  }

  function saveStore(k, v) {
    try {
      localStorage.setItem(k, JSON.stringify(v));
    } catch {}
  }

  function cleanPrefix(raw) {
    return String(raw || '').trim().replace(/^\/+|\/+$/g, '') || 'localtest';
  }

  function loadConfig() {
    const s = loadStore(STORE_CFG, null);
    if (!s || typeof s !== 'object') return { ...DEFAULT_CONFIG };
    return {
      prefix: cleanPrefix(s.prefix ?? DEFAULT_CONFIG.prefix),
      apiKey: typeof s.apiKey === 'string' ? s.apiKey : DEFAULT_CONFIG.apiKey,
      maxScans: Math.max(1, Number.parseInt(s.maxScans, 10) || DEFAULT_CONFIG.maxScans),
    };
  }

  function saveConfig() {
    state.config = {
      prefix: cleanPrefix($('cfgPrefix').value),
      apiKey: $('cfgApiKey').value,
      maxScans: Math.max(1, Number.parseInt($('cfgMaxScans').value, 10) || 1),
    };
    saveStore(STORE_CFG, state.config);
    updateCapacityHeader();
  }

  function updateCapacityHeader() {
    const running = state.statusData?.counts?.running ?? (state.statusData?.running?.length || 0);
    $('cntCapacity').textContent = `/ ${state.config.maxScans}`;
    $('tabRunningPill').textContent = `${running}/${state.config.maxScans}`;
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
      const p = new URL(u);
      return p.protocol === 'http:' || p.protocol === 'https:' ? p.href : null;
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

  function labelize(key) {
    return String(key || '')
      .replace(/([a-z])([A-Z])/g, '$1 $2')
      .replace(/[_-]+/g, ' ')
      .replace(/\b\w/g, (c) => c.toUpperCase());
  }

  function extractErr(res, fallback = 'Request failed') {
    const j = res?.json;
    if (j && typeof j === 'object') {
      if (Array.isArray(j.detail)) {
        return j.detail.map((d) => `${d.loc ? d.loc.join('.') + ': ' : ''}${d.msg || ''}`).join(' | ');
      }
      if (typeof j.detail === 'string') return j.detail;
      if (typeof j.error === 'string') return j.error;
      if (typeof j.message === 'string') return j.message;
    }
    return res?.text || res?.statusText || fallback;
  }

  function fetchUrl(path) {
    const p = path.startsWith('/') ? path : `/${path}`;
    return state.useSameOrigin ? p : `${API_BASE_URL}${p}`;
  }

  async function apiFetch(method, path, { body = null, auth = true, signal = null } = {}) {
    const headers = {};
    if (auth && state.config.apiKey) headers['X-API-Key'] = state.config.apiKey;
    let payload = null;
    if (body !== null && body !== undefined) {
      headers['Content-Type'] = 'application/json';
      payload = typeof body === 'string' ? body : JSON.stringify(body);
    }
    const t0 = performance.now();
    const resp = await fetch(fetchUrl(path), { method, headers, body: payload, signal });
    const ms = Math.round(performance.now() - t0);
    const text = await resp.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {}
    return { ok: resp.ok, status: resp.status, statusText: resp.statusText, ms, text, json };
  }

  // =========================================================================
  // 1. Health & Live Status
  // =========================================================================
  async function checkHealth() {
    const dot = $('healthDot');
    const txt = $('healthText');
    const err = $('connectionError');
    try {
      const res = await apiFetch('GET', '/health', { auth: false });
      if (res.ok && res.json?.ok === true) {
        dot.className = 'dot ok';
        txt.textContent = `Connected (${res.ms}ms)`;
        err.hidden = true;
        return true;
      }
      dot.className = 'dot err';
      txt.textContent = `Error ${res.status}`;
      $('connectionErrorMsg').textContent = `Health check failed with HTTP ${res.status}.`;
      err.hidden = false;
      return false;
    } catch (e) {
      dot.className = 'dot err';
      txt.textContent = 'Offline';
      $('connectionErrorMsg').textContent = `Cannot reach API (${e.message}). Start with "node serve.mjs" and open http://localhost:3000.`;
      err.hidden = false;
      return false;
    }
  }

  async function fetchStatus() {
    const base = `/${state.config.prefix}/status`;
    const params = new URLSearchParams();
    if (state.statusBatchId) params.set('batch_id', state.statusBatchId);
    const lim = Number($('statusLimitSelect')?.value || 500);
    if (lim !== 500) params.set('limit', String(lim));
    const qs = params.toString();
    const path = qs ? `${base}?${qs}` : base;
    try {
      const res = await apiFetch('GET', path, { auth: true });
      if (!res.ok) {
        $('lastSyncedText').textContent = `Error ${res.status}: ${extractErr(res)}`;
        return;
      }
      state.statusData = res.json || { counts: {}, running: [], left: [], done: [], failed: [] };
      $('lastSyncedText').textContent = `Updated ${new Date().toLocaleTimeString()}`;
      renderScans();
      populateScopeDropdowns();
    } catch (e) {
      $('lastSyncedText').textContent = `Sync error: ${e.message}`;
    }
  }

  function renderScans() {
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
    $('cntLeft').textContent = String(nLeft);
    $('cntDone').textContent = String(nDone);
    $('cntFailed').textContent = String(nFail);
    updateCapacityHeader();

    // Running cards
    const runBox = $('runningList');
    if (running.length === 0) {
      runBox.innerHTML = `<div class="empty-box">No scans currently running. <button type="button" class="link-btn" data-goto="new">Start a new scan</button></div>`;
    } else {
      runBox.innerHTML = running.map(renderRunningCard).join('');
    }

    // Queued table
    $('queuedSection').hidden = left.length === 0;
    const leftTb = $('leftTbody');
    if (left.length === 0) {
      leftTb.innerHTML = '<tr><td colspan="5" class="empty-cell">Queue is empty.</td></tr>';
    } else {
      const sorted = [...left].sort((a, b) => (a.queue_position ?? 9999) - (b.queue_position ?? 9999));
      leftTb.innerHTML = sorted
        .map((s) => `
          <tr>
            <td class="mono"><strong>#${esc(s.queue_position ?? '—')}</strong></td>
            <td><strong>${esc(s.target)}</strong></td>
            <td><span class="tag">${esc(s.mode || 'domain')}</span></td>
            <td class="mono muted" data-live-since="${esc(s.created_at || '')}">${esc(s.created_at ? fmtDur(Date.now() / 1000 - Number(s.created_at)) : '—')}</td>
            <td>
              <button type="button" class="btn btn-sm" data-delete-scan="${esc(s.scan_id)}" data-force-del="1">Cancel</button>
            </td>
          </tr>
        `)
        .join('');
    }

    // Completed table
    const doneTb = $('doneTbody');
    if (done.length === 0) {
      doneTb.innerHTML = '<tr><td colspan="5" class="empty-cell">No completed scans yet.</td></tr>';
    } else {
      doneTb.innerHTML = done
        .map((s) => {
          const dur =
            s.started_at && s.finished_at
              ? fmtDur(Number(s.finished_at) - Number(s.started_at))
              : s.finished_at
                ? new Date(Number(s.finished_at) * 1000).toLocaleTimeString()
                : 'Done';
          const summary =
            s.summary && typeof s.summary === 'object'
              ? `<div class="summary-tags">${Object.entries(s.summary)
                  .map(([k, v]) => `<span class="tag">${esc(labelize(k))}: ${esc(typeof v === 'object' ? JSON.stringify(v) : v)}</span>`)
                  .join('')}</div>`
              : '<span class="muted">—</span>';
          return `
            <tr>
              <td>
                <strong>${esc(s.target)}</strong>
                ${s.partial ? ' <span class="tag med">partial</span>' : ''}
              </td>
              <td><span class="tag">${esc(s.mode || 'domain')}</span></td>
              <td>${summary}</td>
              <td class="mono muted">${esc(dur)}</td>
              <td>
                <div class="row-gap">
                  <button type="button" class="btn btn-sm btn-primary" data-view-scan="${esc(s.scan_id)}" data-only="all">Findings</button>
                  <button type="button" class="btn btn-sm" data-view-scan="${esc(s.scan_id)}" data-only="private">Private</button>
                  <button type="button" class="btn btn-sm" data-view-scan="${esc(s.scan_id)}" data-only="failures">Failures</button>
                  <button type="button" class="btn btn-sm" data-delete-scan="${esc(s.scan_id)}">Delete</button>
                </div>
              </td>
            </tr>
          `;
        })
        .join('');
    }

    // Failed table
    $('failedSection').hidden = failed.length === 0;
    const failTb = $('failedTbody');
    failTb.innerHTML = failed
      .map((s) => `
        <tr>
          <td><strong>${esc(s.target)}</strong></td>
          <td><span class="tag">${esc(s.mode || 'domain')}</span></td>
          <td style="color:var(--danger);">${esc(s.error || s.reason || s.message || 'Scan failed')}</td>
          <td>
            <div class="row-gap">
              <button type="button" class="btn btn-sm" data-view-scan="${esc(s.scan_id)}" data-only="failures">Failures</button>
              <button type="button" class="btn btn-sm" data-rerun-target="${esc(s.target)}" data-rerun-mode="${esc(s.mode || 'domain')}">Re-run</button>
              <button type="button" class="btn btn-sm" data-delete-scan="${esc(s.scan_id)}">Delete</button>
            </div>
          </td>
        </tr>
      `)
      .join('');
  }

  const PIPELINE_PHASES = [
    { key: 'recon', label: '1. Recon', match: ['recon', 'subfinder', 'discovery', 'probing', 'httpx', 'queued'] },
    { key: 'crawl', label: '2. Crawl', match: ['crawl', 'crawling', 'katana', 'gau', 'archives'] },
    { key: 'manifests', label: '3. Manifests', match: ['manifest', 'manifests', 'root'] },
    { key: 'parsing', label: '4. Parsing', match: ['parse', 'parsing', 'ast'] },
    { key: 'registry', label: '5. Registry & CVEs', match: ['registry', 'enrich', 'enrichment', 'osv', 'vuln'] },
  ];

  function resolvePhaseIndex(phaseStr, phasesList) {
    const p = String(phaseStr || '').toLowerCase();
    for (let i = 0; i < phasesList.length; i++) {
      if (phasesList[i].match.some((m) => p.includes(m))) return i;
    }
    return 0;
  }

  function renderRunningCard(s) {
    const p = s.progress || {};
    const phase = String(p.phase || s.phase || 'running').toLowerCase();
    const counts = p.counts || {};
    const js = p.parsing?.js || { done: 0, total: 0 };
    const pkg = p.parsing?.pkg || { done: 0, total: 0 };
    const reg = p.registry || { done: 0, total: 0 };

    const pct = (obj) => (obj.total > 0 ? Math.min(100, Math.round((obj.done / obj.total) * 100)) : 0);
    const jsPct = pct(js);
    const pkgPct = pct(pkg);
    const regPct = pct(reg);

    const phases = s.mode === 'urls' ? PIPELINE_PHASES.slice(3) : PIPELINE_PHASES;
    const activeIdx = resolvePhaseIndex(phase, phases);

    const elapsed = s.started_at ? fmtDur(Date.now() / 1000 - Number(s.started_at)) : '—';

    return `
      <div class="scan-card">
        <div class="scan-card-top">
          <div>
            <strong style="font-size:1.1rem;">${esc(s.target)}</strong>
            <span class="tag info" style="margin-left:0.5rem;">${esc(phase)}</span>
            <span class="tag" style="margin-left:0.3rem;">${esc(s.mode || 'domain')}</span>
            <span class="muted mono" style="margin-left:0.6rem;">Elapsed: <strong data-live-since="${esc(s.started_at || '')}">${esc(elapsed)}</strong></span>
          </div>
          <div class="row-gap">
            <button type="button" class="btn btn-sm" data-view-scan="${esc(s.scan_id)}" data-only="failures">Failures</button>
            <button type="button" class="btn btn-sm" data-delete-scan="${esc(s.scan_id)}" data-force-del="1">Cancel</button>
          </div>
        </div>

        <div class="phase-track">
          ${phases
            .map((ph, idx) => `<div class="phase-step ${idx < activeIdx ? 'done' : idx === activeIdx ? 'active' : ''}">${esc(ph.label)}</div>`)
            .join('')}
        </div>

        <div class="scan-metrics">
          <div class="metric-box"><div class="k">Subdomains</div><div class="v">${counts.subdomains ?? 0}</div></div>
          <div class="metric-box"><div class="k">Live Hosts</div><div class="v">${counts.live_hosts ?? 0}</div></div>
          <div class="metric-box"><div class="k">Files Found</div><div class="v">${counts.files_found ?? 0}</div></div>
          <div class="metric-box"><div class="k">Blocked</div><div class="v">${counts.blocked ?? 0}</div></div>
        </div>

        <div class="prog-grid">
          <div class="prog-item">
            <div class="prog-head"><span>JS Files</span><span class="mono">${js.done ?? 0} / ${js.total ?? 0} (${jsPct}%)</span></div>
            <div class="prog-track"><div class="prog-bar" style="width:${jsPct}%"></div></div>
          </div>
          <div class="prog-item">
            <div class="prog-head"><span>Manifests</span><span class="mono">${pkg.done ?? 0} / ${pkg.total ?? 0} (${pkgPct}%)</span></div>
            <div class="prog-track"><div class="prog-bar" style="width:${pkgPct}%"></div></div>
          </div>
          <div class="prog-item">
            <div class="prog-head"><span>Registry Checks</span><span class="mono">${reg.done ?? 0} / ${reg.total ?? 0} (${regPct}%)</span></div>
            <div class="prog-track"><div class="prog-bar" style="width:${regPct}%"></div></div>
          </div>
        </div>
      </div>
    `;
  }

  function populateScopeDropdowns() {
    const d = state.statusData;
    const all = d ? [...(d.running || []), ...(d.left || []), ...(d.done || []), ...(d.failed || [])] : [];

    // Batches map
    const batches = new Map();
    all.forEach((s) => {
      if (!s.batch_id) return;
      if (!batches.has(s.batch_id)) batches.set(s.batch_id, []);
      batches.get(s.batch_id).push(s.target);
    });
    state.batchHistory.forEach((b) => {
      if (b.batch_id && !batches.has(b.batch_id)) batches.set(b.batch_id, b.targets || []);
    });

    // Status batch filter
    const statusSel = $('statusBatchSelect');
    const curStatus = state.statusBatchId;
    statusSel.innerHTML =
      '<option value="">All Batches</option>' +
      [...batches.entries()]
        .map(([bid, tgts]) => {
          const label = tgts.length ? `${tgts.slice(0, 2).join(', ')}${tgts.length > 2 ? ` +${tgts.length - 2}` : ''}` : bid.slice(0, 10);
          return `<option value="${esc(bid)}" ${bid === curStatus ? 'selected' : ''}>Batch: ${esc(label)}</option>`;
        })
        .join('');

    // Findings scope dropdown (by target/batch, no UUIDs needed)
    const fSel = $('findingsTargetSelect');
    const prevF = fSel.value;
    const optGroups = ['<option value="all">All Completed Scans</option>'];
    if (batches.size > 0) {
      optGroups.push('<optgroup label="By Batch">');
      for (const [bid, tgts] of batches.entries()) {
        const label = tgts.length ? `${tgts.slice(0, 2).join(', ')}${tgts.length > 2 ? ` +${tgts.length - 2}` : ''}` : bid.slice(0, 10);
        optGroups.push(`<option value="batch_id:${esc(bid)}">${esc(label)} (batch)</option>`);
      }
      optGroups.push('</optgroup>');
    }
    const doneAndFailed = [...(d?.done || []), ...(d?.failed || [])];
    if (doneAndFailed.length > 0) {
      optGroups.push('<optgroup label="By Scan">');
      for (const s of doneAndFailed) {
        optGroups.push(`<option value="scan_id:${esc(s.scan_id)}">${esc(s.target)} (${esc(s.mode || 'domain')})</option>`);
      }
      optGroups.push('</optgroup>');
    }
    fSel.innerHTML = optGroups.join('');
    if ([...fSel.options].some((o) => o.value === prevF)) fSel.value = prevF;

    // Cleanup scope dropdown
    const cSel = $('cleanupScopeSelect');
    const prevC = cSel.value;
    const cOpts = ['<option value="all">All finished scans (leaves running scans untouched)</option>'];
    if (batches.size > 0) {
      cOpts.push('<optgroup label="Specific Batch">');
      for (const [bid, tgts] of batches.entries()) {
        const label = tgts.length ? `${tgts.slice(0, 2).join(', ')}${tgts.length > 2 ? ` +${tgts.length - 2}` : ''}` : bid.slice(0, 10);
        cOpts.push(`<option value="batch_id:${esc(bid)}">Batch: ${esc(label)}</option>`);
      }
      cOpts.push('</optgroup>');
    }
    if (all.length > 0) {
      cOpts.push('<optgroup label="Specific Scan">');
      for (const s of all) {
        cOpts.push(`<option value="scan_id:${esc(s.scan_id)}">${esc(s.target)} (${esc(s.phase || s.state || 'scan')})</option>`);
      }
      cOpts.push('</optgroup>');
    }
    cSel.innerHTML = cOpts.join('');
    if ([...cSel.options].some((o) => o.value === prevC)) cSel.value = prevC;
  }

  // =========================================================================
  // 2. New Scan
  // =========================================================================
  function parseLines(txt) {
    return String(txt || '')
      .split(/[\r\n,]+/)
      .map((s) => s.trim())
      .filter(Boolean);
  }

  function addHeaderRow(k = '', v = '') {
    const row = document.createElement('div');
    row.className = 'kv-row';
    row.innerHTML = `
      <input type="text" class="mono h-key" placeholder="Header name" value="${esc(k)}" />
      <input type="text" class="mono h-val" placeholder="Value" value="${esc(v)}" />
      <button type="button" class="btn btn-sm h-del">×</button>
    `;
    row.querySelector('.h-del').addEventListener('click', () => row.remove());
    $('headersContainer').appendChild(row);
  }

  async function submitNewScan(e) {
    e.preventDefault();
    const targets = parseLines($('scanTargets').value);
    const fb = $('submitFeedback');

    if (targets.length === 0) {
      fb.hidden = false;
      fb.className = 'err-box';
      fb.textContent = 'Enter at least one domain or URL.';
      $('scanTargets').focus();
      return;
    }

    const mode = $('scanMode').value;
    const payload = { targets, mode };
    const profile = $('scanProfile').value;
    if (profile) payload.profile = profile;

    const prio = Number.parseInt($('scanPriority').value, 10);
    if (Number.isInteger(prio) && prio > 0) payload.priority = Math.min(9, prio);

    const maxH = Number.parseFloat($('scanMaxHours').value);
    if (Number.isFinite(maxH) && maxH > 0) payload.max_hours = Math.min(336, maxH);

    const parsers = [...document.querySelectorAll('#parsersCheckboxes input:checked')].map((c) => c.value);
    if (parsers.length > 0 && parsers.length < 6) payload.parsers = parsers;

    const excl = parseLines($('scanExclude').value);
    if (excl.length > 0) payload.exclude_hosts = excl;

    const headers = {};
    document.querySelectorAll('#headersContainer .kv-row').forEach((r) => {
      const k = r.querySelector('.h-key').value.trim();
      const v = r.querySelector('.h-val').value.trim();
      if (k) headers[k] = v;
    });
    if (Object.keys(headers).length > 0) payload.headers = headers;

    $('submitScanBtn').disabled = true;
    fb.hidden = true;

    try {
      const res = await apiFetch('POST', `/${state.config.prefix}/batch-request`, { body: payload, auth: true });
      if (!res.ok) {
        fb.hidden = false;
        fb.className = 'err-box';
        fb.textContent = `Could not start scan (${res.status}): ${extractErr(res)}`;
        return;
      }

      const data = res.json || {};
      if (data.batch_id) {
        state.batchHistory.unshift({
          batch_id: data.batch_id,
          count: data.count ?? targets.length,
          mode,
          targets: targets.slice(0, 10),
          payload,
          at: new Date().toLocaleTimeString(),
        });
        if (state.batchHistory.length > 20) state.batchHistory.length = 20;
        saveStore(STORE_BATCHES, state.batchHistory);
        renderBatchHistory();
      }

      await fetchStatus();

      if ($('autoSwitchToLive').checked) {
        switchTab('scans');
      } else {
        fb.hidden = false;
        fb.className = 'ok-box';
        fb.innerHTML = `Started <strong>${esc(data.count ?? targets.length)}</strong> scan(s). <button type="button" class="link-btn" data-goto="scans">View Live Scans</button>`;
      }
    } catch (err) {
      fb.hidden = false;
      fb.className = 'err-box';
      fb.textContent = `Network error: ${err.message}`;
    } finally {
      $('submitScanBtn').disabled = false;
    }
  }

  function renderBatchHistory() {
    const box = $('batchHistoryBox');
    if (state.batchHistory.length === 0) {
      box.innerHTML = '<div class="muted">No scans submitted in this session yet.</div>';
      return;
    }
    box.innerHTML = state.batchHistory
      .map(
        (b, i) => `
        <div class="history-row">
          <div>
            <strong>${esc((b.targets || []).slice(0, 3).join(', '))}${(b.targets || []).length > 3 ? ` +${b.targets.length - 3}` : ''}</strong>
            <span class="tag">${esc(b.mode)} · ${b.count}</span>
            <span class="muted mono">${esc(b.at)}</span>
          </div>
          <div class="row-gap">
            <button type="button" class="btn btn-sm" data-watch-batch="${esc(b.batch_id)}">Live</button>
            <button type="button" class="btn btn-sm" data-view-batch="${esc(b.batch_id)}">Findings</button>
            <button type="button" class="btn btn-sm" data-load-batch="${i}">Re-fill</button>
          </div>
        </div>
      `
      )
      .join('');
  }

  // =========================================================================
  // 3. Findings (GET /<prefix>/batch-get)
  // =========================================================================
  function buildBatchGetPath() {
    const scope = $('findingsTargetSelect').value;
    const only = $('findingsOnlySelect').value;
    const params = new URLSearchParams();
    if (scope && scope !== 'all') {
      const idx = scope.indexOf(':');
      if (idx > 0) params.set(scope.slice(0, idx), scope.slice(idx + 1));
    }
    if (only && only !== 'all') params.set('only', only);
    const qs = params.toString();
    return `/${state.config.prefix}/batch-get${qs ? `?${qs}` : ''}`;
  }

  function normalizeRow(raw, only) {
    if (only === 'failures') {
      return {
        _raw: raw,
        _failure: true,
        endpoint: raw.endpoint || raw.url || raw.sourceEndpoint || '—',
        stage: raw.stage || raw.phase || 'failure',
        statusCode: raw.status_code ?? raw.statusCode ?? raw.status ?? '—',
        error: raw.error || raw.reason || raw.message || 'Unknown error',
        target: raw.target || '—',
      };
    }
    const vulns = Array.isArray(raw.vulnerabilities) ? raw.vulnerabilities : [];
    const exploitCount = vulns.reduce((a, v) => a + (Array.isArray(v.exploitDbIds) ? v.exploitDbIds.length : 0), 0);
    const hasKev = vulns.some((v) => v.kev === true || v.inKev === true || v.cisaKev === true);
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
      hasKev,
      maxEpss,
      target: raw.target || '',
    };
  }

  async function loadFindings() {
    if (state.streamAbort) state.streamAbort.abort();
    const ctrl = new AbortController();
    state.streamAbort = ctrl;

    const path = buildBatchGetPath();
    const only = $('findingsOnlySelect').value;
    state.resultsRaw = [];
    state.resultsOnly = only;
    state.expandedIdx = null;

    $('conflictNotice').hidden = true;
    $('findingsStatusBar').hidden = false;
    $('findingsStatusText').textContent = 'Loading findings...';
    $('loadFindingsBtn').disabled = true;
    $('abortFindingsBtn').hidden = false;

    try {
      const headers = {};
      if (state.config.apiKey) headers['X-API-Key'] = state.config.apiKey;
      const resp = await fetch(fetchUrl(path), { method: 'GET', headers, signal: ctrl.signal });

      if (resp.status === 409) {
        $('conflictNotice').hidden = false;
        $('findingsStatusText').textContent = 'Scan is still in progress.';
        renderFindings();
        return;
      }

      if (!resp.ok) {
        const txt = await resp.text();
        $('findingsStatusText').textContent = `Error ${resp.status}: ${txt.slice(0, 200) || resp.statusText}`;
        renderFindings();
        return;
      }

      const rows = [];
      let bytes = 0;

      if (resp.body && resp.body.getReader) {
        const reader = resp.body.getReader();
        const dec = new TextDecoder('utf-8');
        let buf = '';
        let lastUi = performance.now();

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          bytes += value.byteLength;
          buf += dec.decode(value, { stream: true });
          const lines = buf.split('\n');
          buf = lines.pop() ?? '';
          for (const ln of lines) {
            const t = ln.trim();
            if (!t) continue;
            try {
              rows.push(normalizeRow(JSON.parse(t), only));
            } catch {}
          }
          if (performance.now() - lastUi > 120) {
            $('findingsStatusText').textContent = `Loaded ${rows.length} record(s) (${fmtBytes(bytes)})...`;
            lastUi = performance.now();
          }
        }
        buf += dec.decode();
        for (const ln of buf.split('\n')) {
          const t = ln.trim();
          if (!t) continue;
          try {
            rows.push(normalizeRow(JSON.parse(t), only));
          } catch {}
        }
      } else {
        const full = await resp.text();
        bytes = full.length;
        for (const ln of full.split('\n')) {
          const t = ln.trim();
          if (!t) continue;
          try {
            rows.push(normalizeRow(JSON.parse(t), only));
          } catch {}
        }
      }

      state.resultsRaw = rows;
      $('tabFindingsPill').textContent = String(rows.length);
      $('findingsStatusText').textContent = `Loaded ${rows.length} record(s) (${fmtBytes(bytes)})`;
      populateFacets(rows);
      renderFindings();
    } catch (e) {
      $('findingsStatusText').textContent = e?.name === 'AbortError' ? 'Stopped.' : `Error: ${e.message}`;
    } finally {
      state.streamAbort = null;
      $('loadFindingsBtn').disabled = false;
      $('abortFindingsBtn').hidden = true;
    }
  }

  function populateFacets(rows) {
    const ecos = new Set();
    const targets = new Set();
    rows.forEach((r) => {
      if (r.ecosystem) ecos.add(r.ecosystem);
      if (r.target && r.target !== '—') targets.add(r.target);
    });
    $('resEcoFilter').innerHTML = '<option value="">All Ecosystems</option>' + [...ecos].sort().map((e) => `<option value="${esc(e)}">${esc(e)}</option>`).join('');
    $('resTargetFilter').innerHTML = '<option value="">All Targets</option>' + [...targets].sort().map((t) => `<option value="${esc(t)}">${esc(t)}</option>`).join('');
  }

  function getFilteredFindings() {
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
        if (q && !`${r.endpoint} ${r.stage} ${r.statusCode} ${r.error} ${r.target}`.toLowerCase().includes(q)) return false;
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

  function tierTag(tier) {
    const t = String(tier || '').toUpperCase();
    if (t === 'CRITICAL') return 'crit';
    if (t === 'HIGH') return 'high';
    if (t === 'MEDIUM') return 'med';
    if (t === 'LOW') return 'low';
    return 'info';
  }

  function renderFindings() {
    const rows = getFilteredFindings();
    $('resCountText').textContent = `${rows.length} / ${state.resultsRaw.length}`;
    const thead = $('resThead');
    const tbody = $('resTbody');

    if (state.resultsOnly === 'failures') {
      thead.innerHTML = '<tr><th>Stage</th><th>Status</th><th>Endpoint</th><th>Error</th><th>Target</th></tr>';
      if (rows.length === 0) {
        tbody.innerHTML = `<tr><td colspan="5" class="empty-cell">${state.resultsRaw.length === 0 ? 'No failures recorded.' : 'No matching failures.'}</td></tr>`;
        return;
      }
      tbody.innerHTML = rows
        .map(
          (r) => `
          <tr>
            <td><span class="tag crit">${esc(r.stage)}</span></td>
            <td class="mono">${esc(r.statusCode)}</td>
            <td class="mono" style="word-break:break-all;">${esc(r.endpoint)}</td>
            <td>${esc(r.error)}</td>
            <td><strong>${esc(r.target)}</strong></td>
          </tr>
        `
        )
        .join('');
      return;
    }

    thead.innerHTML = '<tr><th>Risk</th><th>Package</th><th>Ecosystem</th><th>Classification</th><th>Target &amp; Source</th><th>Vulnerabilities</th></tr>';
    if (rows.length === 0) {
      tbody.innerHTML = `<tr><td colspan="6" class="empty-cell">${state.resultsRaw.length === 0 ? 'Select a scan above and click <strong>Load Findings</strong>.' : 'No findings match your filters.'}</td></tr>`;
      return;
    }

    tbody.innerHTML = rows
      .map((r, i) => {
        const open = state.expandedIdx === i;
        const vulnCell =
          r.vulnerabilities.length === 0
            ? '<span class="muted">None</span>'
            : `<span class="tag crit">${r.vulnerabilities.length} CVE/GHSA</span>` +
              (r.hasKev ? ' <span class="tag crit">CISA KEV</span>' : '') +
              (r.exploitCount > 0 ? ` <span class="tag crit">Exploit-DB (${r.exploitCount})</span>` : '') +
              (r.maxEpss > 0 ? ` <span class="tag med">EPSS ${(r.maxEpss * 100).toFixed(1)}%</span>` : '');

        return `
          <tr class="clickable" data-res-idx="${i}">
            <td class="mono"><strong>${esc(r.riskScore)}</strong> <span class="tag ${tierTag(r.riskTier)}">${esc(r.riskTier)}</span></td>
            <td class="mono"><strong>${esc(r.dependency)}</strong>${r.version ? ` <span class="muted">${esc(r.version)}</span>` : ''}</td>
            <td class="mono">${esc(r.ecosystem)}</td>
            <td>
              <span class="tag ${r.isPublic ? '' : 'priv'}">${r.isPublic ? 'PUBLIC' : 'PRIVATE'}</span>
              <div class="muted mono" style="margin-top:0.2rem;font-size:0.82rem;">${esc(r.classification)}</div>
            </td>
            <td>
              <div><strong>${esc(r.target || '—')}</strong></div>
              <div class="muted mono" style="word-break:break-all;font-size:0.82rem;">${esc(r.sourceEndpoint || '—')}</div>
            </td>
            <td>${vulnCell}</td>
          </tr>
          ${open ? `<tr class="detail-row"><td colspan="6">${renderFindingDetail(r)}</td></tr>` : ''}
        `;
      })
      .join('');
  }

  function renderFindingDetail(r) {
    const ep = safeUrl(r.sourceEndpoint);
    const vulnsHtml =
      r.vulnerabilities.length === 0
        ? ''
        : r.vulnerabilities
            .map((v) => {
              const ghsa = v.id?.startsWith('GHSA-') ? `https://github.com/advisories/${encodeURIComponent(v.id)}` : null;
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
                  <div class="row-gap" style="margin-bottom:0.3rem;">
                    ${ghsa ? `<a href="${ghsa}" target="_blank" rel="noopener noreferrer" class="mono"><strong>${esc(v.id)} ↗</strong></a>` : `<strong class="mono">${esc(v.id || 'Advisory')}</strong>`}
                    <span class="tag ${tierTag(v.severity)}">${esc(v.severity || 'UNKNOWN')}</span>
                    ${v.epss ? `<span class="muted mono">EPSS ${(v.epss * 100).toFixed(2)}% (p${((v.epssPercentile || 0) * 100).toFixed(1)})</span>` : ''}
                  </div>
                  <div style="margin-bottom:0.35rem;">${esc(v.summary || '')}</div>
                  <div class="row-gap">${aliases} ${exploits}</div>
                </div>
              `;
            })
            .join('');

    return `
      ${r.riskReason ? `<div style="margin-bottom:0.75rem;"><strong>Why flagged:</strong> ${esc(r.riskReason)}</div>` : ''}
      <div class="detail-grid">
        <div class="detail-kv"><div class="k">Source Endpoint</div><div class="v mono">${ep ? `<a href="${ep}" target="_blank" rel="noopener noreferrer">${esc(r.sourceEndpoint)} ↗</a>` : esc(r.sourceEndpoint || '—')}</div></div>
        <div class="detail-kv"><div class="k">Type &amp; Evidence</div><div class="v">${esc(r.type || '—')} ${r.evidence.length ? `<div class="summary-tags">${r.evidence.map((e) => `<span class="tag">${esc(e)}</span>`).join('')}</div>` : ''}</div></div>
      </div>
      ${vulnsHtml}
    `;
  }

  function exportFindings(fmt) {
    const rows = getFilteredFindings();
    if (!rows.length) return;
    const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    let content = '';
    let mime = 'text/plain;charset=utf-8';
    if (fmt === 'jsonl') {
      content = rows.map((r) => JSON.stringify(r._raw)).join('\n') + '\n';
      mime = 'application/x-ndjson;charset=utf-8';
    } else if (fmt === 'json') {
      content = JSON.stringify(rows.map((r) => r._raw), null, 2);
      mime = 'application/json;charset=utf-8';
    } else if (fmt === 'csv') {
      const q = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
      content =
        state.resultsOnly === 'failures'
          ? 'stage,status_code,endpoint,error,target\n' + rows.map((r) => [r.stage, r.statusCode, r.endpoint, r.error, r.target].map(q).join(',')).join('\n')
          : 'riskTier,riskScore,dependency,version,ecosystem,isPublic,classification,target,sourceEndpoint,riskReason\n' +
            rows.map((r) => [r.riskTier, r.riskScore, r.dependency, r.version, r.ecosystem, r.isPublic, r.classification, r.target, r.sourceEndpoint, r.riskReason].map(q).join(',')).join('\n');
      mime = 'text/csv;charset=utf-8';
    } else {
      const lines = ['# Module Finder Report', '', '| Tier | Score | Package | Ecosystem | Classification | Target | Source |', '|---|---:|---|---|---|---|---|'];
      rows.forEach((r) => {
        if (!r._failure) lines.push(`| ${r.riskTier} | ${r.riskScore} | \`${r.dependency}\` | ${r.ecosystem} | ${r.classification} | ${r.target} | ${r.sourceEndpoint} |`);
      });
      content = lines.join('\n') + '\n';
      mime = 'text/markdown;charset=utf-8';
    }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([content], { type: mime }));
    a.download = `module-finder-${ts}.${fmt}`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1500);
  }

  // =========================================================================
  // 4. Cleanup (DELETE /<prefix>/delete)
  // =========================================================================
  async function executeDelete(path, boxEl) {
    try {
      const res = await apiFetch('DELETE', path, { auth: true });
      if (!res.ok) {
        if (boxEl) boxEl.innerHTML = `<div class="err-box">Delete failed (${res.status}): ${esc(extractErr(res))}</div>`;
        return;
      }
      const d = res.json || {};
      if (boxEl) {
        boxEl.className = '';
        boxEl.innerHTML = `
          <div class="resp-grid">
            <div class="resp-card"><div class="k">Deleted Scans</div><div class="v">${esc(d.deleted_scans ?? 0)}</div></div>
            <div class="resp-card"><div class="k">Skipped Running</div><div class="v">${esc(d.skipped_running ?? 0)}</div></div>
            <div class="resp-card"><div class="k">Cache Cleared</div><div class="v"><span class="tag ${d.cache_cleared ? 'ok' : ''}">${d.cache_cleared ? 'Yes' : 'No'}</span></div></div>
            <div class="resp-card"><div class="k">Space Freed</div><div class="v">${esc(d.freed_mb ?? 0)} MB</div></div>
          </div>
        `;
      }
      fetchStatus();
    } catch (e) {
      if (boxEl) boxEl.innerHTML = `<div class="err-box">${esc(e.message)}</div>`;
    }
  }

  // =========================================================================
  // Navigation, Timers & Events
  // =========================================================================
  function switchTab(name) {
    state.activeTab = name;
    document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === name));
    document.querySelectorAll('.panel-view').forEach((p) => p.classList.toggle('active', p.id === `tab-${name}`));
    if (name === 'scans') fetchStatus();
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

  function startLiveTicker() {
    if (state.tickTimer) clearInterval(state.tickTimer);
    state.tickTimer = setInterval(() => {
      const now = Date.now() / 1000;
      document.querySelectorAll('[data-live-since]').forEach((el) => {
        const ts = Number(el.dataset.liveSince);
        if (ts > 0) el.textContent = fmtDur(now - ts);
      });
    }, 1000);
  }

  function wireEvents() {
    ['cfgPrefix', 'cfgApiKey', 'cfgMaxScans'].forEach((id) => {
      $(id).addEventListener('change', () => {
        saveConfig();
        checkHealth().then((ok) => ok && fetchStatus());
      });
      $(id).addEventListener('input', saveConfig);
    });

    $('healthBadge').addEventListener('click', checkHealth);
    $('retryHealthBtn').addEventListener('click', () => checkHealth().then((ok) => ok && fetchStatus()));
    $('pollSelect').addEventListener('change', (e) => {
      state.pollMs = Number(e.target.value) || 0;
      startPolling();
    });
    $('refreshBtn').addEventListener('click', () => {
      checkHealth();
      fetchStatus();
    });

    document.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => switchTab(t.dataset.tab)));

    // Live Scans
    $('statusBatchSelect').addEventListener('change', (e) => {
      state.statusBatchId = e.target.value;
      fetchStatus();
    });
    $('statusLimitSelect').addEventListener('change', fetchStatus);
    $('viewAllFindingsBtn').addEventListener('click', () => {
      $('findingsTargetSelect').value = 'all';
      $('findingsOnlySelect').value = 'all';
      switchTab('findings');
      loadFindings();
    });
    $('viewAllPrivateBtn').addEventListener('click', () => {
      $('findingsTargetSelect').value = 'all';
      $('findingsOnlySelect').value = 'private';
      switchTab('findings');
      loadFindings();
    });

    // New Scan
    $('scanTargets').addEventListener('input', () => {
      $('targetCountText').textContent = String(parseLines($('scanTargets').value).length);
    });
    $('dedupeBtn').addEventListener('click', () => {
      const uniq = [...new Set(parseLines($('scanTargets').value))];
      $('scanTargets').value = uniq.join('\n');
      $('targetCountText').textContent = String(uniq.length);
    });
    $('targetsFileInput').addEventListener('change', async (e) => {
      const f = e.target.files?.[0];
      if (!f) return;
      const txt = (await f.text()).trim();
      const cur = $('scanTargets').value.trim();
      $('scanTargets').value = cur ? `${cur}\n${txt}` : txt;
      $('targetCountText').textContent = String(parseLines($('scanTargets').value).length);
      e.target.value = '';
    });
    $('addHeaderBtn').addEventListener('click', () => addHeaderRow());
    $('addBountyHeaderBtn').addEventListener('click', () => addHeaderRow('X-Bug-Bounty', 'researcher-handle'));
    $('loadSampleBtn').addEventListener('click', () => {
      $('scanTargets').value = 'example.com\ntarget2.com';
      $('targetCountText').textContent = '2';
    });
    $('clearFormBtn').addEventListener('click', () => {
      $('scanTargets').value = '';
      $('scanExclude').value = '';
      $('headersContainer').innerHTML = '';
      $('targetCountText').textContent = '0';
      $('submitFeedback').hidden = true;
    });
    $('newScanForm').addEventListener('submit', submitNewScan);
    $('clearHistoryBtn').addEventListener('click', () => {
      state.batchHistory = [];
      saveStore(STORE_BATCHES, []);
      renderBatchHistory();
    });

    // Findings
    $('loadFindingsBtn').addEventListener('click', loadFindings);
    $('abortFindingsBtn').addEventListener('click', () => state.streamAbort?.abort());
    $('exportSelect').addEventListener('change', (e) => {
      if (e.target.value) {
        exportFindings(e.target.value);
        e.target.value = '';
      }
    });
    $('conflictFailuresBtn').addEventListener('click', () => {
      $('findingsOnlySelect').value = 'failures';
      loadFindings();
    });
    $('conflictLiveBtn').addEventListener('click', () => switchTab('scans'));

    ['resSearch', 'resTierFilter', 'resVisFilter', 'resEcoFilter', 'resTargetFilter', 'resSort', 'resHasExploit', 'resHasVuln'].forEach((id) => {
      const el = $(id);
      el.addEventListener(el.type === 'text' ? 'input' : 'change', () => {
        state.expandedIdx = null;
        renderFindings();
      });
    });
    $('resResetBtn').addEventListener('click', () => {
      $('resSearch').value = '';
      $('resTierFilter').value = '';
      $('resVisFilter').value = '';
      $('resEcoFilter').value = '';
      $('resTargetFilter').value = '';
      $('resSort').value = 'riskDesc';
      $('resHasExploit').checked = false;
      $('resHasVuln').checked = false;
      state.expandedIdx = null;
      renderFindings();
    });

    // Cleanup
    const syncDelBtn = () => {
      const force = $('delForce').checked;
      $('delForceConfirmWrap').hidden = !force;
      $('runDeleteBtn').disabled = force && !$('delForceConfirm').checked;
    };
    $('delForce').addEventListener('change', syncDelBtn);
    $('delForceConfirm').addEventListener('change', syncDelBtn);
    $('runDeleteBtn').addEventListener('click', async () => {
      const p = new URLSearchParams();
      const scope = $('cleanupScopeSelect').value;
      if (scope && scope !== 'all') {
        const idx = scope.indexOf(':');
        if (idx > 0) p.set(scope.slice(0, idx), scope.slice(idx + 1));
      }
      if ($('delIncludeCache').checked) p.set('include_cache', 'true');
      if ($('delForce').checked) p.set('force', 'true');
      const qs = p.toString();
      $('runDeleteBtn').disabled = true;
      await executeDelete(`/${state.config.prefix}/delete${qs ? `?${qs}` : ''}`, $('deleteResultBox'));
      $('delForceConfirm').checked = false;
      syncDelBtn();
    });

    // Delegated clicks
    document.addEventListener('click', (e) => {
      const gotoBtn = e.target.closest('[data-goto]');
      if (gotoBtn) return switchTab(gotoBtn.dataset.goto);

      const viewScan = e.target.closest('[data-view-scan]');
      if (viewScan) {
        $('findingsTargetSelect').value = `scan_id:${viewScan.dataset.viewScan}`;
        $('findingsOnlySelect').value = viewScan.dataset.only || 'all';
        switchTab('findings');
        return loadFindings();
      }

      const viewBatch = e.target.closest('[data-view-batch]');
      if (viewBatch) {
        $('findingsTargetSelect').value = `batch_id:${viewBatch.dataset.viewBatch}`;
        $('findingsOnlySelect').value = 'all';
        switchTab('findings');
        return loadFindings();
      }

      const watchBatch = e.target.closest('[data-watch-batch]');
      if (watchBatch) {
        state.statusBatchId = watchBatch.dataset.watchBatch;
        switchTab('scans');
        return;
      }

      const delScan = e.target.closest('[data-delete-scan]');
      if (delScan) {
        const id = delScan.dataset.deleteScan;
        const force = delScan.dataset.forceDel === '1';
        const qs = `scan_id=${encodeURIComponent(id)}${force ? '&force=true' : ''}`;
        return executeDelete(`/${state.config.prefix}/delete?${qs}`, null);
      }

      const rerun = e.target.closest('[data-rerun-target]');
      if (rerun) {
        $('scanMode').value = rerun.dataset.rerunMode || 'domain';
        $('scanTargets').value = rerun.dataset.rerunTarget;
        $('targetCountText').textContent = '1';
        return switchTab('new');
      }

      const loadBatch = e.target.closest('[data-load-batch]');
      if (loadBatch) {
        const b = state.batchHistory[Number(loadBatch.dataset.loadBatch)];
        if (b?.payload) {
          $('scanMode').value = b.payload.mode || 'domain';
          $('scanTargets').value = (b.payload.targets || []).join('\n');
          $('targetCountText').textContent = String((b.payload.targets || []).length);
          $('scanProfile').value = b.payload.profile || 'standard';
          $('scanExclude').value = (b.payload.exclude_hosts || []).join('\n');
        }
        return;
      }

      const resRow = e.target.closest('tr[data-res-idx]');
      if (resRow) {
        const idx = Number(resRow.dataset.resIdx);
        state.expandedIdx = state.expandedIdx === idx ? null : idx;
        return renderFindings();
      }
    });
  }

  async function init() {
    $('cfgPrefix').value = state.config.prefix;
    $('cfgApiKey').value = state.config.apiKey;
    $('cfgMaxScans').value = String(state.config.maxScans);
    updateCapacityHeader();
    renderBatchHistory();
    wireEvents();

    if (window.location.protocol === 'http:' || window.location.protocol === 'https:') {
      try {
        const r = await fetch('/__proxy', { cache: 'no-store' });
        state.useSameOrigin = r.ok;
      } catch {
        state.useSameOrigin = false;
      }
    }

    const ok = await checkHealth();
    if (ok) fetchStatus();
    startPolling();
    startLiveTicker();
  }

  document.addEventListener('DOMContentLoaded', init);
})();
