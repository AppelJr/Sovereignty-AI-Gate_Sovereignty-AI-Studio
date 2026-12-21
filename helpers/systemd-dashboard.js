/* System D dashboard adapter. Read-only API calls require an explicit
 * session-level bridge enablement and owner authentication. No token storage.
 */
(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const API_BASE = (location.protocol === 'https:' ? 'https:' : 'http:') + '//127.0.0.1:9899';
  const LANES = ['SPEECH', 'TEXT', 'IMAGE', 'BUILD'];
  let ownerToken = null;

  function setText(id, value) {
    const node = $(id);
    if (node) node.textContent = value == null ? 'Unavailable' : String(value);
  }

  function mode() {
    return window.SG_OFFLINE_FIRST && window.SG_OFFLINE_FIRST.getMode
      ? window.SG_OFFLINE_FIRST.getMode()
      : 'local';
  }

  function showMode() {
    const local = !window.SG_OFFLINE_FIRST || window.SG_OFFLINE_FIRST.isLocalMode();
    setText('sdModeStatus', local
      ? 'LOCAL MODE — network requests disabled'
      : 'HYBRID SESSION — loopback API enabled; remote network remains policy-controlled');
    $('sdEnableBridge').hidden = !local;
    $('sdDisableBridge').hidden = local;
  }

  function showError(message) {
    const node = $('sdError');
    if (!node) return;
    node.hidden = !message;
    node.textContent = message || '';
  }

  function clearEvidence() {
    for (const id of ['sdMeters', 'sdOperations', 'sdAuthorization', 'sdAlerts', 'sdScar', 'sdTransfers']) {
      const node = $(id);
      if (node) node.replaceChildren();
    }
    setText('sdOverallStatus', 'NOT_LOADED');
    setText('sdAsOf', 'No evidence loaded.');
  }

  async function request(path, options = {}) {
    if (window.SG_OFFLINE_FIRST && window.SG_OFFLINE_FIRST.isLocalMode()) {
      throw new Error('BLOCKED_OFFLINE_MODE: explicitly enable the loopback bridge first');
    }
    const headers = new Headers(options.headers || {});
    headers.set('Accept', 'application/json');
    if (options.body) headers.set('Content-Type', 'application/json');
    if (ownerToken) headers.set('Authorization', 'Bearer ' + ownerToken);
    const response = await fetch(API_BASE + path, {
      ...options,
      headers,
      cache: 'no-store',
      credentials: 'omit',
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
      const detail = body && body.detail;
      const reason = detail && typeof detail === 'object'
        ? (detail.status || detail.reason || JSON.stringify(detail))
        : (detail || body.error || response.statusText);
      const error = new Error(String(reason || ('HTTP ' + response.status)));
      error.status = response.status;
      throw error;
    }
    return body;
  }

  function table(containerId, columns, rows, emptyText) {
    const root = $(containerId);
    root.replaceChildren();
    if (!Array.isArray(rows) || rows.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'sd-empty';
      empty.textContent = emptyText || 'NO_EVIDENCE';
      root.appendChild(empty);
      return;
    }
    const wrap = document.createElement('div');
    wrap.className = 'sd-table-wrap';
    const tbl = document.createElement('table');
    tbl.className = 'sd-table';
    const thead = document.createElement('thead');
    const headRow = document.createElement('tr');
    for (const column of columns) {
      const th = document.createElement('th');
      th.textContent = column.label;
      headRow.appendChild(th);
    }
    thead.appendChild(headRow);
    const tbody = document.createElement('tbody');
    for (const row of rows) {
      const tr = document.createElement('tr');
      for (const column of columns) {
        const td = document.createElement('td');
        const value = row[column.key];
        td.textContent = value == null ? '—' : String(value);
        tr.appendChild(td);
      }
      tbody.appendChild(tr);
    }
    tbl.append(thead, tbody);
    wrap.appendChild(tbl);
    root.appendChild(wrap);
  }

  function renderOverview(data) {
    setText('sdOverallStatus', data.status || 'UNPROVEN');
    setText('sdAsOf', 'Source: ' + (data.source || 'unknown') + ' · As of: ' + (data.as_of || 'unknown'));

    const meters = Array.isArray(data.meters) ? data.meters : [];
    const laneRows = [];
    for (const lane of LANES) {
      const matching = meters.filter((item) => String(item.lane_id).toUpperCase() === lane);
      if (!matching.length) {
        laneRows.push({
          lane_id: lane, provider_id: '—', unit: '—', meter_count: '—',
          granted_units: '—', consumed_units: '—', remaining_units: '—',
          status: 'NOT_CONFIGURED',
        });
      } else {
        laneRows.push(...matching);
      }
    }
    table('sdMeters', [
      {key:'lane_id',label:'Lane'}, {key:'provider_id',label:'Provider'},
      {key:'unit',label:'Unit'}, {key:'meter_count',label:'Meters'},
      {key:'granted_units',label:'Granted'}, {key:'consumed_units',label:'Consumed'},
      {key:'remaining_units',label:'Remaining'}, {key:'status',label:'Status'},
    ], laneRows, 'NO_METER_EVIDENCE');

    table('sdOperations', [
      {key:'lane_id',label:'Lane'}, {key:'provider_id',label:'Provider'},
      {key:'unit',label:'Unit'}, {key:'state',label:'State'},
      {key:'operation_count',label:'Operations'}, {key:'attempts_total',label:'Attempts'},
      {key:'queued_count',label:'Queued'}, {key:'running_count',label:'Running'},
    ], data.operations, 'NO_OPERATION_EVIDENCE');

    const auth = data.owner_authorization || {};
    const keys = auth.keys || {};
    const authRows = [
      {name:'Authorization gate',value:auth.status || 'UNPROVEN'},
      {name:'Verifier role INSERT',value:auth.verifier_role_ready ? 'READY' : 'BLOCKED'},
      {name:'Owner admin role',value:auth.owner_admin_role_ready ? 'READY' : 'BLOCKED'},
      {name:'Active ML-DSA-87 keys',value:keys.active_mldsa87 ?? 'Unavailable'},
      {name:'Active Ed25519 keys',value:keys.active_ed25519 ?? 'Unavailable'},
      {name:'Paired owner identities',value:keys.active_owner_key_pairs ?? 'Unavailable'},
    ];
    table('sdAuthorization', [
      {key:'name',label:'Control'}, {key:'value',label:'State'},
    ], authRows, 'AUTHORIZATION_EVIDENCE_UNAVAILABLE');
    const authRecords = Array.isArray(auth.records) ? auth.records : [];
    if (authRecords.length) {
      const heading = document.createElement('p');
      heading.className = 'sd-empty';
      heading.textContent = 'Single-use authorization records';
      $('sdAuthorization').appendChild(heading);
      const rows = authRecords.map((row) => ({
        action_type: row.action_type, total: row.total,
        consumed: row.consumed, expired_unused: row.expired_unused,
      }));
      tableAppend('sdAuthorization', [
        {key:'action_type',label:'Action'}, {key:'total',label:'Total'},
        {key:'consumed',label:'Consumed'}, {key:'expired_unused',label:'Expired unused'},
      ], rows);
    }

    table('sdAlerts', [
      {key:'severity',label:'Severity'}, {key:'total',label:'Total'},
      {key:'pending',label:'Pending delivery'},
    ], data.alerts, 'NO_ALERT_OUTBOX_EVIDENCE');

    table('sdScar', [
      {key:'event_type',label:'SCAR event'}, {key:'total',label:'Count'},
      {key:'latest_at',label:'Latest event'},
    ], data.scar_events, 'NO_SCAR_EVENT_EVIDENCE');

    const transferRows = [];
    for (const row of (Array.isArray(data.transfers) ? data.transfers : [])) {
      transferRows.push({
        kind:'TRANSFER', lane_id:row.lane_id,
        path:String(row.source_provider) + ' → ' + String(row.destination_provider),
        unit:row.unit, count:row.transfer_count, amount:row.amount_total,
      });
    }
    for (const row of (Array.isArray(data.queue_releases) ? data.queue_releases : [])) {
      transferRows.push({
        kind:'QUEUE_RELEASE', lane_id:row.lane_id,
        path:row.provider_id, unit:row.unit,
        count:row.released_count, amount:'—',
      });
    }
    table('sdTransfers', [
      {key:'kind',label:'Type'}, {key:'lane_id',label:'Lane'},
      {key:'path',label:'Provider / path'}, {key:'unit',label:'Unit'},
      {key:'count',label:'Count'}, {key:'amount',label:'Amount'},
    ], transferRows, 'NO_HANDOFF_OR_RELEASE_EVIDENCE');
  }

  function tableAppend(containerId, columns, rows) {
    const root = $(containerId);
    const wrap = document.createElement('div');
    wrap.className = 'sd-table-wrap';
    const tbl = document.createElement('table');
    tbl.className = 'sd-table';
    const head = document.createElement('tr');
    for (const column of columns) {
      const th = document.createElement('th');
      th.textContent = column.label;
      head.appendChild(th);
    }
    const thead = document.createElement('thead');
    thead.appendChild(head);
    const tbody = document.createElement('tbody');
    for (const row of rows) {
      const tr = document.createElement('tr');
      for (const column of columns) {
        const td = document.createElement('td');
        td.textContent = row[column.key] == null ? '—' : String(row[column.key]);
        tr.appendChild(td);
      }
      tbody.appendChild(tr);
    }
    tbl.append(thead, tbody);
    wrap.appendChild(tbl);
    root.appendChild(wrap);
  }

  async function refresh() {
    clearEvidence();
    showError('');
    try {
      const data = await request('/api/v1/system-d/overview', { method: 'GET' });
      renderOverview(data);
    } catch (error) {
      clearEvidence();
      setText('sdOverallStatus', error.status === 503 ? 'BLOCKED' : 'UNAVAILABLE');
      showError((error.status ? 'HTTP ' + error.status + ': ' : '') + error.message);
    }
  }

  function signOut() {
    ownerToken = null;
    $('sdPassword').value = '';
    $('sdLoginPanel').hidden = false;
    $('sdConsole').hidden = true;
    clearEvidence();
    showError('');
  }

  $('sdEnableBridge').addEventListener('click', () => {
    if (window.SG_OFFLINE_FIRST) window.SG_OFFLINE_FIRST.setMode('hybrid', false);
    $('sdLoginPanel').hidden = false;
    showMode();
  });
  $('sdDisableBridge').addEventListener('click', () => {
    signOut();
    if (window.SG_OFFLINE_FIRST) window.SG_OFFLINE_FIRST.setMode('local', false);
    showMode();
  });
  $('sdLoginForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    showError('');
    try {
      const result = await request('/api/v1/auth/login', {
        method: 'POST',
        body: JSON.stringify({
          username: $('sdUsername').value,
          password: $('sdPassword').value,
        }),
      });
      ownerToken = result.access_token;
      $('sdPassword').value = '';
      $('sdLoginPanel').hidden = true;
      $('sdConsole').hidden = false;
      $('sdRefresh').disabled = false;
      await refresh();
    } catch (error) {
      ownerToken = null;
      showError(error.message);
    }
  });
  $('sdRefresh').addEventListener('click', refresh);
  $('sdSignOut').addEventListener('click', signOut);

  const boot = $('bootScreen');
  if (boot) boot.classList.remove('active');
  $('systemDScreen').classList.add('active');
  if (mode() === 'hybrid' || mode() === 'online') {
    $('sdLoginPanel').hidden = false;
  }
  showMode();
})();
