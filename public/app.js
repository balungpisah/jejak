const CATEGORY_OPTIONS = {
  adverse: [
    ['clipped-video', 'Deceptively clipped / edited video'],
    ['fabricated-media', 'Recycled or fabricated media'],
    ['misattributed-quote', 'Misattributed or altered quote'],
    ['missing-crucial-context', 'Missing crucial original context'],
    ['coordinated-impersonation', 'Impersonation / deceptive account'],
  ],
  favorable: [
    ['uncut-primary-source', 'Published uncut primary footage / document'],
    ['verified-reporting', 'Accurate reporting matching primary source'],
    ['transparent-correction', 'Issued clear, timely correction'],
    ['community-vouch', 'Direct community vouch'],
  ],
};

const state = {
  bootstrap: null,
  currentTab: 'check',
  currentCheckInput: '',
  currentView: 'community',
  lastReport: null,
  pendingResolutionInput: null,
};

const $ = (sel) => document.querySelector(sel);

function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeHref(raw) {
  if (typeof raw !== 'string') return null;
  try {
    const u = new URL(raw);
    if (u.protocol === 'https:' || u.protocol === 'http:') return u.href;
  } catch {
    return null;
  }
  return null;
}

function showToast(message, isError = false) {
  const el = $('#toast');
  el.textContent = message;
  el.classList.toggle('is-error', isError);
  el.hidden = false;
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => {
    el.hidden = true;
  }, 4500);
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    credentials: 'same-origin',
    headers: {
      Accept: 'application/json',
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
    },
    ...options,
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data?.error?.message || `Request failed (${res.status})`);
  }
  return data;
}

function switchTab(tab) {
  state.currentTab = tab;
  document.querySelectorAll('.tab').forEach((btn) => {
    btn.classList.toggle('is-active', btn.dataset.tab === tab);
  });
  ['check', 'queue', 'bot', 'charter'].forEach((id) => {
    $(`#panel-${id}`).hidden = id !== tab;
  });
  if (tab === 'queue') {
    loadQueue().catch((e) => showToast(e.message, true));
  }
}

function syncCategoryDropdown() {
  const dir = document.querySelector('input[name="direction"]:checked')?.value || 'adverse';
  const select = $('#receipt-category');
  select.innerHTML = CATEGORY_OPTIONS[dir]
    .map(([val, label]) => `<option value="${esc(val)}">${esc(label)}</option>`)
    .join('');
  const reqSpan = $('#receipt-url-req');
  const urlInput = $('#receipt-url');
  if (dir === 'adverse') {
    reqSpan.textContent = '(required for flags)';
    urlInput.required = true;
  } else {
    reqSpan.textContent = '(recommended for vouches)';
    urlInput.required = false;
  }
}

function renderHeaderAndCharter() {
  const b = state.bootstrap;
  if (!b) return;

  $('#topbar-lens-label').textContent = b.community.name;
  const engineLabel = b.trustBackend === 'ratahq'
    ? 'Live RataHQ Ledger (Production Consumer API v1)'
    : 'Local Preview Engine (faithful ratahq-evidence-flow-trust/1)';
  $('#engine-status-text').textContent = engineLabel;

  const badge = $('#queue-count');
  badge.textContent = String(b.pendingCount ?? 0);
  badge.hidden = !b.pendingCount;

  // Demo persona switcher
  const select = $('#persona-select');
  if (b.mode === 'demo' && Array.isArray(b.demoPersonas)) {
    select.hidden = false;
    const roleTag = (r) => (r === 'judge' ? 'Judge' : r === 'bot-demo' ? 'Unvouched Bot' : 'Member');
    select.innerHTML = [
      '<option value="">Guest (read-only)</option>',
      ...b.demoPersonas.map((u) => (
        `<option value="${esc(u.id)}" ${b.currentUser?.id === u.id ? 'selected' : ''}>`
        + `${esc(u.display_name)} · ${roleTag(u.role)}</option>`
      )),
    ].join('');
  } else {
    select.hidden = true;
  }

  // Receipt actor note
  const actorNote = $('#receipt-actor-note');
  if (b.currentUser) {
    actorNote.textContent = `Submitting as ${b.currentUser.display_name} (@${b.currentUser.handle})`;
  } else {
    actorNote.textContent = 'Select a demo persona (top-right) or join under Charter to submit.';
  }

  // Charter tab
  $('#charter-title').textContent = `${b.community.name} — Charter & Judges`;
  $('#charter-scope').textContent = `Scope: ${b.community.scope_label} (context_id: ${b.community.context_id})`;
  $('#charter-body').textContent = b.community.charter;
  $('#charter-rule').textContent = b.community.receipt_rule;
  $('#charter-meta').textContent = `Trust backend: ${b.trustBackend} · Platform anchor handle: ${b.platformHandle}`;

  // Judges list + Personal Circle vouching
  const vouchedSet = new Set((b.peerVouches || []).map((v) => v.target_user_id));
  const judgesEl = $('#judges-list');
  judgesEl.innerHTML = b.judges.map((j) => {
    const isSelf = b.currentUser?.id === j.id;
    const alreadyVouched = vouchedSet.has(j.id);
    const btnHtml = !b.currentUser || isSelf
      ? ''
      : alreadyVouched
        ? '<span class="pill pill-corroborated-favorable">In your personal circle</span>'
        : `<button type="button" class="btn btn-quiet btn-sm" data-vouch-peer="${esc(j.id)}">Add to my circle</button>`;
    return `
      <div class="judge-card">
        <div>
          <div class="judge-name">${esc(j.display_name)}</div>
          <div class="mono small-muted">@${esc(j.handle)} · Named Judge</div>
          <p class="judge-bio">${esc(j.bio || 'Declared community judge.')}</p>
        </div>
        <div>${btnHtml}</div>
      </div>
    `;
  }).join('');

  // Tracked accounts list
  const trackedEl = $('#tracked-list');
  if (!b.trackedAccounts || b.trackedAccounts.length === 0) {
    trackedEl.innerHTML = '<p class="small-muted">No accounts checked yet. Paste a link above to start.</p>';
  } else {
    trackedEl.innerHTML = b.trackedAccounts.map((item) => `
      <button type="button" class="tracked-row" data-check-url="${esc(item.profileUrl || `${item.platform}:${item.displayHandle}`)}">
        <div class="tracked-left">
          <div class="tracked-title">
            <span>${esc(item.displayHandle)}</span>
            <span class="platform-tag">${esc(item.platform)}</span>
            ${item.accountAge ? `<span class="age-tag ${item.accountAge.isNewAccount ? 'is-new' : ''}">${esc(item.accountAge.label)}</span>` : ''}
          </div>
          <div class="tracked-sub">${esc(item.verdict.headline)} · ${item.receiptCount} receipt${item.receiptCount === 1 ? '' : 's'}</div>
        </div>
        <span class="state-pill state-${esc(item.verdict.state)}">${esc(item.verdict.emoji)} ${esc(item.verdict.label)}</span>
      </button>
    `).join('');
  }
}

function renderReceiptCard(r, options = {}) {
  const isPending = r.status === 'pending-verification';
  const isDisputed = r.status === 'disputed';
  const isContradicted = r.status === 'contradicted';

  let statusPill = '';
  if (r.status === 'corroborated') {
    statusPill = r.direction === 'adverse'
      ? '<span class="pill pill-corroborated-adverse">Verified flag</span>'
      : '<span class="pill pill-corroborated-favorable">Verified source</span>';
  } else if (isPending) {
    statusPill = '<span class="pill pill-pending">Pending review · 0 public weight</span>';
  } else if (isDisputed) {
    statusPill = '<span class="pill pill-disputed">Disputed · excluded from score</span>';
  } else if (isContradicted) {
    statusPill = '<span class="pill pill-contradicted">Contradicted by judge</span>';
  }

  const postHref = safeHref(r.post_url);
  const receiptHref = safeHref(r.receipt_url);
  const dirLabel = r.direction === 'adverse' ? 'Flag' : 'Vouch';

  const verificationsHtml = (r.verifications || []).map((v) => (
    `<div class="small-muted"><strong>Judge @${esc(v.judge_handle)} (${esc(v.bearing)}):</strong> ${esc(v.justification)}</div>`
  )).join('');

  const disputesHtml = (r.disputes || []).map((d) => {
    const cHref = safeHref(d.counter_url);
    return `<div class="small-muted"><strong>Disputed by ${esc(d.disputer_name)}:</strong> ${esc(d.reason)}${cHref ? ` · <a href="${esc(cHref)}" target="_blank" rel="noopener noreferrer">Counter-source</a>` : ''}</div>`;
  }).join('');

  const subjectPrefix = options.showSubject
    ? `<span class="mono">${esc(r.subject_platform)} · ${esc(r.subject_display_name)}</span>`
    : '';

  const judgeControls = options.showJudgeControls
    ? `
      <div class="judge-verify-controls">
        <input type="text" data-just-for="${esc(r.id)}" placeholder="Brief verification note (e.g. Checked full uncut broadcast at 14:20)" />
        <button type="button" class="btn btn-approve btn-sm" data-verify-id="${esc(r.id)}" data-bearing="corroborates">Corroborate</button>
        <button type="button" class="btn btn-reject btn-sm" data-verify-id="${esc(r.id)}" data-bearing="contradicts">Contradict</button>
      </div>
    `
    : '';

  const disputeBtn = !options.showJudgeControls && !isDisputed && !isContradicted
    ? `<button type="button" class="btn btn-quiet btn-sm" data-dispute-id="${esc(r.id)}">Dispute</button>`
    : '';

  return `
    <article class="receipt-item ${isPending ? 'is-pending' : ''} ${isDisputed ? 'is-disputed' : ''}">
      <div class="receipt-top">
        <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;">
          ${statusPill}
          <span class="mono">${esc(dirLabel)} · ${esc(r.category)}</span>
          ${subjectPrefix}
        </div>
        <span class="small-muted">by ${esc(r.actor_display_name)} (@${esc(r.actor_handle_name)})</span>
      </div>
      <p class="receipt-summary">${esc(r.summary)}</p>
      <div class="receipt-links">
        ${postHref ? `<a href="${esc(postHref)}" target="_blank" rel="noopener noreferrer">Checked post ↗</a>` : ''}
        ${receiptHref ? `<a href="${esc(receiptHref)}" target="_blank" rel="noopener noreferrer">Primary receipt / uncut source ↗</a>` : '<span class="muted-label">No source link attached</span>'}
      </div>
      ${verificationsHtml}
      ${disputesHtml}
      ${judgeControls}
      ${disputeBtn ? `<div class="receipt-foot"><span class="mono">${esc(r.ratahq_record_id)}</span>${disputeBtn}</div>` : ''}
    </article>
  `;
}

function renderVerdict(report) {
  state.lastReport = report;
  const slot = $('#verdict-slot');
  const resolveForm = $('#resolve-handle-form');

  if (report.needsAccountResolution) {
    slot.innerHTML = '';
    state.pendingResolutionInput = report.parsed.normalizedInput;
    $('#resolve-handle-msg').textContent = report.message;
    resolveForm.hidden = false;
    $('#resolve-handle-input').focus();
    return;
  }

  resolveForm.hidden = true;
  state.pendingResolutionInput = null;

  const { verdict, subject, opinion, receipts, refereeDirectory } = report;
  const profileHref = safeHref(subject.profileUrl);

  // Build RataHQ Lineage & Math details (strictly preserves abstentions: no numbers when withheld!)
  let proofBodyHtml = '';
  if (verdict.withheld) {
    proofBodyHtml = `
      <p class="small-muted">
        <strong>RataHQ abstained:</strong> <code class="mono">${esc((opinion.abstentions || []).join(', '))}</code>.
        Per RataHQ’s contract, an abstention is never converted into zero or distrust — withheld numbers remain absent.
      </p>
      <div class="lineage-list mono">
        Method: ${esc(opinion.lineage?.method_id)} · Params: ${esc(opinion.lineage?.parameter_set_id || opinion.lineage?.parameter_source)} · Disputed excluded: ${esc(opinion.disputed_excluded ?? 0)}
      </div>
    `;
  } else {
    const refItems = (opinion.explanation?.referees || []).map((ref) => {
      const info = refereeDirectory?.[ref.member];
      const name = info ? info.label : `${ref.member.slice(0, 10)}…`;
      const pathLabels = (ref.path?.members || []).map((m) => refereeDirectory?.[m]?.label || `${m.slice(0, 8)}…`);
      return `<li><strong>${esc(name)}</strong> (referee weight <code class="mono">${esc(ref.referee_weight)}</code>, delivered <code class="mono">${esc(ref.weight)}</code>)${pathLabels.length ? ` — path: ${esc(pathLabels.join(' → '))}` : ''}</li>`;
    }).join('');

    proofBodyHtml = `
      <div class="proof-grid">
        <div class="metric-cell"><span class="metric-label">Expected</span><span class="metric-val">${esc(opinion.expected)}</span></div>
        <div class="metric-cell"><span class="metric-label">Lower bound</span><span class="metric-val">${esc(opinion.lower_bound ?? 'withheld')}</span></div>
        <div class="metric-cell"><span class="metric-label">Uncertainty</span><span class="metric-val">${esc(opinion.uncertainty)}</span></div>
        <div class="metric-cell"><span class="metric-label">Favourable (R)</span><span class="metric-val">${esc(opinion.favourable)}</span></div>
        <div class="metric-cell"><span class="metric-label">Unfavourable (N)</span><span class="metric-val">${esc(opinion.unfavourable)}</span></div>
        <div class="metric-cell"><span class="metric-label">Evidence band</span><span class="metric-val">${esc(opinion.band)}</span></div>
      </div>
      <div class="lineage-list">
        <div><code class="mono">method=${esc(opinion.lineage?.method_id)} · params=${esc(opinion.lineage?.parameter_set_id || opinion.lineage?.parameter_source)} · disputed_excluded=${esc(opinion.disputed_excluded ?? 0)}</code></div>
        ${refItems ? `<ul>${refItems}</ul>` : ''}
      </div>
    `;
  }

  const receiptsHtml = receipts.length === 0
    ? '<p class="small-muted">No receipts submitted for this account yet. If you verified a post or caught a clipped video, submit the first receipt.</p>'
    : `<div class="receipt-stack">${receipts.map((r) => renderReceiptCard(r)).join('')}</div>`;

  slot.innerHTML = `
    <article class="verdict-card">
      <div class="verdict-banner state-${esc(verdict.state)}">
        <div>
          <div class="verdict-badge">${esc(verdict.emoji)} ${esc(verdict.label)}</div>
          <div class="verdict-subject">
            ${profileHref
              ? `<a href="${esc(profileHref)}" target="_blank" rel="noopener noreferrer"><strong>${esc(subject.displayHandle)}</strong></a>`
              : `<strong>${esc(subject.displayHandle)}</strong>`}
            <span class="platform-tag">${esc(subject.platform)}</span>
            ${subject.accountAge
              ? `<span class="age-tag ${subject.accountAge.isNewAccount ? 'is-new' : ''}">${esc(subject.accountAge.label)}</span>`
              : '<span class="age-tag">Account age unknown</span>'}
          </div>
        </div>

        <div class="view-switch" role="group" aria-label="Trust view">
          <button type="button" class="${opinion.view === 'community' ? 'is-active' : ''}" data-switch-view="community">Community lens</button>
          <button type="button" class="${opinion.view === 'personal' ? 'is-active' : ''}" data-switch-view="personal">My circle</button>
        </div>
      </div>

      <div class="verdict-body">
        <div class="verdict-lens-line">${esc(verdict.lensLabel)}</div>
        <h2 class="verdict-headline">${esc(verdict.headline)}</h2>
        <p class="verdict-explanation">${esc(verdict.explanation)}</p>

        <div class="verdict-actions">
          <button type="button" class="btn btn-primary btn-sm" id="btn-copy-bot-reply">Copy @jejak reply</button>
          <button type="button" class="btn btn-quiet btn-sm" id="btn-flag-this">🔴 Flag misleading post</button>
          <button type="button" class="btn btn-quiet btn-sm" id="btn-vouch-this">🟢 Vouch / Back source</button>
        </div>

        <div class="receipts-block">
          <h3>Receipts &amp; history (${receipts.length})</h3>
          ${receiptsHtml}
        </div>

        <details class="proof-details">
          <summary>Inspect RataHQ trust math &amp; referral lineage</summary>
          ${proofBodyHtml}
        </details>
      </div>
    </article>
  `;
}

async function runCheck(input, options = {}) {
  const clean = String(input ?? '').trim();
  if (!clean) return;
  state.currentCheckInput = clean;
  const view = options.view ?? state.currentView;
  state.currentView = view;
  $('#check-input').value = clean;

  const params = new URLSearchParams({ input: clean, view });
  if (options.manualHandle) params.set('handle', options.manualHandle);

  const report = await api(`/api/check?${params.toString()}`);
  renderVerdict(report);
}

async function loadBootstrap() {
  state.bootstrap = await api('/api/bootstrap');
  renderHeaderAndCharter();
}

async function loadQueue() {
  const { items } = await api('/api/queue');
  const b = state.bootstrap;
  const isJudge = b?.currentUser?.role === 'judge';
  const banner = $('#queue-role-banner');
  if (!isJudge) {
    banner.hidden = false;
    banner.innerHTML = 'You are viewing the Judge Queue in read-only mode. Switch to a <strong>Named Judge</strong> (top-right in demo mode, e.g. <em>Raka Pratama</em> or <em>Nadia Kusuma</em>) to corroborate or contradict receipts.';
  } else {
    banner.hidden = true;
  }

  const list = $('#queue-list');
  if (!items || items.length === 0) {
    list.innerHTML = '<div class="card"><p class="small-muted">All submitted receipts have been reviewed by community judges.</p></div>';
    return;
  }

  list.innerHTML = items
    .map((r) => renderReceiptCard(r, { showSubject: true, showJudgeControls: isJudge }))
    .join('');
}

function openReceiptForm(direction, prefillTarget = '') {
  const sec = $('#submit-receipt-section');
  sec.hidden = false;
  const radio = document.querySelector(`input[name="direction"][value="${direction}"]`);
  if (radio) radio.checked = true;
  syncCategoryDropdown();
  if (prefillTarget) {
    $('#receipt-target').value = prefillTarget;
  }
  $('#receipt-form-title').textContent = direction === 'adverse'
    ? 'Flag a misleading post with receipt'
    : 'Vouch / back a primary-source account';
  sec.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

// ---- Event Wiring ----

document.querySelectorAll('.tab').forEach((btn) => {
  btn.addEventListener('click', () => switchTab(btn.dataset.tab));
});

$('#brand-home').addEventListener('click', (e) => {
  e.preventDefault();
  switchTab('check');
});

$('#check-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await runCheck($('#check-input').value, { view: 'community' });
  } catch (err) {
    showToast(err.message, true);
  }
});

$('#resolve-handle-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const manualHandle = $('#resolve-handle-input').value.trim();
    await runCheck(state.pendingResolutionInput, { manualHandle, view: 'community' });
    $('#resolve-handle-input').value = '';
  } catch (err) {
    showToast(err.message, true);
  }
});

document.addEventListener('click', async (e) => {
  const sampleBtn = e.target.closest('[data-sample]');
  if (sampleBtn) {
    try {
      await runCheck(sampleBtn.dataset.sample, { view: 'community' });
    } catch (err) {
      showToast(err.message, true);
    }
    return;
  }

  const trackedBtn = e.target.closest('[data-check-url]');
  if (trackedBtn) {
    try {
      await runCheck(trackedBtn.dataset.checkUrl, { view: 'community' });
      window.scrollTo({ top: 0, behavior: 'smooth' });
    } catch (err) {
      showToast(err.message, true);
    }
    return;
  }

  const viewBtn = e.target.closest('[data-switch-view]');
  if (viewBtn) {
    const targetView = viewBtn.dataset.switchView;
    try {
      await runCheck(state.currentCheckInput, { view: targetView });
    } catch (err) {
      showToast(err.message, true);
    }
    return;
  }

  if (e.target.id === 'btn-copy-bot-reply' && state.lastReport?.botReply) {
    try {
      await navigator.clipboard.writeText(state.lastReport.botReply);
      showToast('Copied @jejak reply card to clipboard.');
    } catch {
      showToast(state.lastReport.botReply);
    }
    return;
  }

  if (e.target.id === 'btn-flag-this') {
    openReceiptForm('adverse', state.lastReport?.parsed?.normalizedInput || state.currentCheckInput);
    return;
  }

  if (e.target.id === 'btn-vouch-this') {
    openReceiptForm('favorable', state.lastReport?.parsed?.normalizedInput || state.currentCheckInput);
    return;
  }

  const disputeBtn = e.target.closest('[data-dispute-id]');
  if (disputeBtn) {
    $('#dispute-receipt-id').value = disputeBtn.dataset.disputeId;
    const u = state.bootstrap?.currentUser;
    $('#dispute-name').value = u ? `@${u.handle}` : '';
    $('#dispute-counter-url').value = '';
    $('#dispute-reason').value = '';
    $('#dispute-dialog').showModal();
    return;
  }

  const verifyBtn = e.target.closest('[data-verify-id]');
  if (verifyBtn) {
    const receiptId = verifyBtn.dataset.verifyId;
    const bearing = verifyBtn.dataset.bearing;
    const noteInput = document.querySelector(`[data-just-for="${CSS.escape(receiptId)}"]`);
    const justification = noteInput?.value?.trim() || (
      bearing === 'corroborates'
        ? 'Verified primary source link matches the reported claim.'
        : 'Source link does not support the submitted claim.'
    );
    try {
      await api(`/api/receipts/${encodeURIComponent(receiptId)}/verify`, {
        method: 'POST',
        body: { bearing, justification },
      });
      showToast(bearing === 'corroborates' ? 'Corroborated in RataHQ!' : 'Contradicted in RataHQ — author reliability updated.');
      await loadBootstrap();
      await loadQueue();
      if (state.currentCheckInput) {
        await runCheck(state.currentCheckInput, { view: state.currentView });
      }
    } catch (err) {
      showToast(err.message, true);
    }
    return;
  }

  const vouchPeerBtn = e.target.closest('[data-vouch-peer]');
  if (vouchPeerBtn) {
    try {
      await api('/api/vouches/peer', {
        method: 'POST',
        body: { targetUserId: vouchPeerBtn.dataset.vouchPeer },
      });
      showToast('Added reviewer to your personal circle!');
      await loadBootstrap();
    } catch (err) {
      showToast(err.message, true);
    }
    return;
  }

  const botPreset = e.target.closest('[data-bot-text]');
  if (botPreset) {
    $('#bot-parent-url').value = botPreset.dataset.botParent || '';
    $('#bot-text').value = botPreset.dataset.botText || '@jejak';
  }
});

$('#btn-open-new-receipt').addEventListener('click', () => openReceiptForm('adverse', ''));
$('#btn-close-receipt-form').addEventListener('click', () => {
  $('#submit-receipt-section').hidden = true;
});

document.querySelectorAll('input[name="direction"]').forEach((r) => {
  r.addEventListener('change', syncCategoryDropdown);
});

$('#receipt-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const fd = new FormData(e.target);
  try {
    const res = await api('/api/receipts', {
      method: 'POST',
      body: {
        direction: fd.get('direction'),
        targetInput: fd.get('targetInput'),
        category: fd.get('category'),
        receiptUrl: fd.get('receiptUrl'),
        accountAgeDays: fd.get('accountAgeDays'),
        summary: fd.get('summary'),
      },
    });
    showToast(res.note || 'Receipt recorded in RataHQ.');
    e.target.reset();
    syncCategoryDropdown();
    $('#submit-receipt-section').hidden = true;
    await loadBootstrap();
    await runCheck(res.subject.profile_url || `${res.subject.platform}:@${res.subject.external_handle}`, { view: state.currentView });
  } catch (err) {
    showToast(err.message, true);
  }
});

$('#btn-close-dispute').addEventListener('click', () => $('#dispute-dialog').close());

$('#dispute-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const receiptId = $('#dispute-receipt-id').value;
  try {
    await api(`/api/receipts/${encodeURIComponent(receiptId)}/dispute`, {
      method: 'POST',
      body: {
        disputerName: $('#dispute-name').value,
        counterUrl: $('#dispute-counter-url').value || null,
        reason: $('#dispute-reason').value,
      },
    });
    $('#dispute-dialog').close();
    showToast('Dispute recorded in RataHQ. That receipt is now excluded from calculations.');
    await loadBootstrap();
    if (state.currentCheckInput) {
      await runCheck(state.currentCheckInput, { view: state.currentView });
    }
  } catch (err) {
    showToast(err.message, true);
  }
});

$('#bot-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const res = await api('/api/bot/command', {
      method: 'POST',
      body: {
        parentUrl: $('#bot-parent-url').value.trim() || null,
        text: $('#bot-text').value.trim(),
      },
    });
    $('#bot-reply-text').textContent = res.reply;
    $('#bot-reply-chars').textContent = `${res.reply.length} chars`;
    $('#bot-reply-box').hidden = false;
    await loadBootstrap();
  } catch (err) {
    showToast(err.message, true);
  }
});

$('#persona-select').addEventListener('change', async (e) => {
  try {
    await api('/api/demo/switch', {
      method: 'POST',
      body: { userId: e.target.value || null },
    });
    await loadBootstrap();
    if (state.currentTab === 'queue') await loadQueue();
    if (state.currentCheckInput) {
      await runCheck(state.currentCheckInput, { view: 'community' });
    }
    showToast(state.bootstrap.currentUser
      ? `Switched to ${state.bootstrap.currentUser.display_name} (${state.bootstrap.currentUser.role}).`
      : 'Switched to Guest mode.');
  } catch (err) {
    showToast(err.message, true);
  }
});

$('#join-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const res = await api('/api/auth/register', {
      method: 'POST',
      body: {
        handle: $('#join-handle').value,
        displayName: $('#join-name').value,
        bio: $('#join-bio').value,
      },
    });
    e.target.reset();
    showToast(`Welcome @${res.user.handle}! Your account is enrolled in RataHQ.`);
    await loadBootstrap();
  } catch (err) {
    showToast(err.message, true);
  }
});

// ---- Boot ----
async function boot() {
  syncCategoryDropdown();
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }
  await loadBootstrap();

  // Check URL query parameter (supports Web Share Target `/share` redirects and shared proof links!)
  const params = new URLSearchParams(window.location.search);
  const incomingCheck = params.get('check');
  if (incomingCheck) {
    await runCheck(incomingCheck, { view: 'community' });
  }
}

boot().catch((err) => showToast(err.message, true));
