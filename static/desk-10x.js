(() => {
  const DEAL_STAGES = ['New Lead', 'Touring / Active', 'Under Contract', 'Closing', 'Closed / Past Client'];
  let activeDrawerContactId = null;
  let drawerTimelineCache = new Map();
  let outreachContact = null;
  let outreachScriptId = 'speed-lead';
  let paletteItems = [];
  let paletteIndex = 0;
  let pendingGoto = false;
  let gotoTimer = null;

  // --- Formatting & Intelligence Helpers ---
  function formatMoney(n, compact = false) {
    const val = Number(n) || 0;
    if (compact && val >= 1000000) return '$' + (val / 1000000).toFixed(val >= 10000000 ? 1 : 2).replace(/\.00$/, '') + 'M';
    if (compact && val >= 1000) return '$' + Math.round(val / 1000) + 'K';
    return '$' + Math.round(val).toLocaleString();
  }

  function initials(c) {
    const a = (c.first_name || '').trim()[0] || '';
    const b = (c.last_name || '').trim()[0] || '';
    return (a + b || '?').toUpperCase();
  }

  function daysBetween(fromDay, toDay) {
    if (!fromDay || !toDay) return null;
    const a = Date.parse(fromDay + 'T12:00:00Z');
    const b = Date.parse(toDay + 'T12:00:00Z');
    if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
    return Math.round((b - a) / 86400000);
  }

  function countdownLabel(prefix, day, dealStage = '') {
    const diff = daysBetween(deskDay(), day);
    if (diff === null) return null;
    if (dealStage === 'Closed / Past Client') return { text: `${prefix} ${date(day)}`, cls: '', days: diff };
    if (diff < 0) {
      if (prefix === 'Insp' || prefix === 'Inspection' || prefix === 'Appr' || prefix === 'Appraisal') {
        return { text: `${prefix} completed`, cls: '', days: diff };
      }
      return { text: `${prefix} ${Math.abs(diff)}d ago`, cls: 'urgent', days: diff };
    }
    if (diff === 0) return { text: `${prefix} today`, cls: 'urgent', days: 0 };
    if (diff === 1) return { text: `${prefix} tomorrow`, cls: 'urgent', days: 1 };
    if (diff <= 7) return { text: `${prefix} in ${diff}d`, cls: 'soon', days: diff };
    if (diff <= 30) return { text: `${prefix} in ${diff}d`, cls: '', days: diff };
    return { text: `${prefix} ${date(day)}`, cls: '', days: diff };
  }

  function stagePillClass(stage) {
    const s = String(stage || '').toLowerCase();
    if (s.includes('new')) return 'stage-new';
    if (s.includes('contract') || s.includes('closing')) return 'stage-contract';
    if (s.includes('closed')) return 'stage-closed';
    if (s.includes('inactive')) return 'stage-inactive';
    return '';
  }

  function pulseFor(c) {
    const today = deskDay();
    const due = c.next_follow_up_at ? CrmToday.day(c.next_follow_up_at, state.timeZone) : '';
    const quiet = quietDaysFor(c);
    if (due && due <= today) return { label: due < today ? 'Overdue' : 'Due today', cls: 'due' };
    if (c.stage === 'New' && !c.last_contact_at) return { label: 'New lead', cls: 'fresh' };
    if (quiet !== null && quiet >= 30) return { label: `Cold ${quiet}d`, cls: 'due' };
    if (quiet !== null && quiet >= 14) return { label: `Cooling ${quiet}d`, cls: 'cooling' };
    return { label: quiet === 0 ? 'Touched today' : 'Active', cls: 'active' };
  }

  function dealsForContact(contactId) {
    return (state.deals || []).filter(d => Number(d.contact_id) === Number(contactId) && !d.archived);
  }

  function primaryDealFor(contactId) {
    const list = dealsForContact(contactId);
    return list.find(d => d.stage !== 'Closed / Past Client') || list[0] || null;
  }

  // --- Power Hour Queue Rendering ---
  function snoozeStripHtml(taskId) {
    return `<div class="snooze-strip" aria-label="Reschedule reminder">
      <button type="button" class="snooze-btn" data-snooze-task="${taskId}" data-snooze-days="1">+1d</button>
      <button type="button" class="snooze-btn" data-snooze-task="${taskId}" data-snooze-days="3">+3d</button>
      <button type="button" class="snooze-btn" data-snooze-task="${taskId}" data-snooze-days="7">+7d</button>
      <button type="button" class="snooze-btn" data-snooze-task="${taskId}" data-snooze-days="30">+30d</button>
    </div>`;
  }

  function taskHtml10x(tasks, empty = 'No open reminders.') {
    if (!tasks.length) return `<p class="empty">${esc(empty)}</p>`;
    return tasks.map(t => {
      const contact = t.contact_id ? contactById(t.contact_id) : null;
      const isDone = Boolean(t.completed_at);
      const prioTag = t.priority === 'High' ? '<span class="pulse-pill due">High</span>' : t.priority === 'Low' ? '<span class="pill stage-inactive">Low</span>' : '';
      return `<div class="queue-row">
        ${isDone
          ? `<button type="button" class="ghost chip-btn" data-reopen-task="${t.id}" title="Reopen reminder">Undo</button>`
          : `<button type="button" class="queue-check" data-complete-task="${t.id}" aria-label="Complete ${esc(t.title)}" title="Mark done">✓</button>`}
        <div class="queue-body">
          <div class="queue-title-line">
            ${t.contact_id
              ? `<button type="button" class="queue-title" data-open-contact="${t.contact_id}">${esc(t.title)}</button>`
              : `<strong class="queue-title">${esc(t.title)}</strong>`}
            ${prioTag}
          </div>
          <div class="queue-meta">
            ${t.contact_name ? `<span>${esc(t.contact_name)}</span><span>·</span>` : ''}
            <span>${isDone ? 'Completed ' + date(t.completed_at) : date(t.due_at)}</span>
          </div>
          ${!isDone ? `<div class="queue-controls">
            ${quickReachLinks(contact)}
            ${t.contact_id ? `<button type="button" class="ghost chip-btn" data-outreach-contact="${t.contact_id}">Outreach</button>` : ''}
            ${t.contact_id ? `<button type="button" class="ghost chip-btn" data-draft-contact="${t.contact_id}" data-reason="${esc(t.title)}">AI Draft</button>` : ''}
          </div>` : ''}
        </div>
        ${!isDone ? `<div class="queue-right">${snoozeStripHtml(t.id)}</div>` : ''}
      </div>`;
    }).join('');
  }

  function todayHtml10x(items, empty) {
    if (!items.length) return `<p class="empty">${esc(empty)}</p>`;
    return items.map(item => {
      if (item.kind === 'task') return taskHtml10x([item]);
      const contact = contactById(item.contact_id);
      return `<div class="queue-row">
        <button type="button" class="queue-check" data-complete-contact="${item.contact_id}" aria-label="Complete follow-up for ${esc(item.contact_name)}" title="Mark follow-up done">✓</button>
        <div class="queue-body">
          <div class="queue-title-line">
            <button type="button" class="queue-title" data-open-contact="${item.contact_id}">${esc(item.contact_name)}</button>
            <span class="pill ${stagePillClass(contact?.stage)}">${esc(contact?.stage || 'Follow-up')}</span>
          </div>
          <div class="queue-meta">
            <span>Scheduled follow-up</span><span>·</span><span>${date(item.due_at)}</span>
          </div>
          <div class="queue-controls">
            ${quickReachLinks(contact)}
            <button type="button" class="ghost chip-btn" data-outreach-contact="${item.contact_id}">Outreach</button>
          </div>
        </div>
        <div class="queue-right">
          <div class="snooze-strip">
            <button type="button" class="snooze-btn" data-bump-contact="${item.contact_id}" data-bump-days="1">+1d</button>
            <button type="button" class="snooze-btn" data-bump-contact="${item.contact_id}" data-bump-days="3">+3d</button>
            <button type="button" class="snooze-btn" data-bump-contact="${item.contact_id}" data-bump-days="7">+7d</button>
          </div>
        </div>
      </div>`;
    }).join('');
  }

  function computeActiveDealStats() {
    const active = (state.deals || []).filter(d => !d.archived && d.stage !== 'Closed / Past Client');
    const volume = active.reduce((s, d) => s + (Number(d.price) || 0), 0);
    const gci = Math.round(active.reduce((s, d) => s + ((Number(d.price) || 0) * ((Number(d.commission_rate) || 0) / 100)), 0));
    const today = deskDay();
    const horizon = CrmToday.addDays(today, 30);
    const closingSoon = active.filter(d => d.closing_date && d.closing_date >= today && d.closing_date <= horizon);
    const buyers = active.filter(d => d.side === 'Buyer').length;
    const sellers = active.filter(d => d.side === 'Seller').length;
    return { active, volume, gci, closingSoon, buyers, sellers };
  }

  function renderTodayExtras(groups) {
    const dealsInfo = computeActiveDealStats();
    const speedLeads = state.todayContacts.filter(c => !c.archived && c.stage === 'New' && !c.last_contact_at);
    const coolingSphere = state.todayContacts.filter(c => {
      if (c.archived || c.stage === 'Inactive' || (c.stage === 'New' && !c.last_contact_at)) return false;
      const q = quietDaysFor(c);
      return q !== null && q >= 14;
    }).sort((a, b) => (quietDaysFor(b) || 0) - (quietDaysFor(a) || 0));

    // Update top KPI cards & sidebar badges
    if ($('#statVolume')) $('#statVolume').textContent = dealsInfo.active.length ? formatMoney(dealsInfo.volume, true) : '$0';
    if ($('#statGciSub')) {
      $('#statGciSub').textContent = dealsInfo.active.length
        ? `Est. GCI ${formatMoney(dealsInfo.gci)} · ${dealsInfo.active.length} active deal${dealsInfo.active.length === 1 ? '' : 's'}`
        : 'Add deals in Pipeline';
    }
    if ($('#statHotLeadsSub')) {
      $('#statHotLeadsSub').textContent = speedLeads.length
        ? `${speedLeads.length} new lead${speedLeads.length === 1 ? '' : 's'} awaiting 1st touch`
        : 'Active or under contract';
    }
    const totalUrgent = groups.today.length + groups.overdue.length;
    const navToday = $('#navTodayBadge');
    if (navToday) {
      navToday.hidden = totalUrgent === 0;
      navToday.textContent = totalUrgent;
      navToday.classList.toggle('urgent', groups.overdue.length > 0);
    }
    const navPipe = $('#navPipelineBadge');
    if (navPipe) {
      navPipe.hidden = dealsInfo.active.length === 0;
      navPipe.textContent = dealsInfo.active.length;
    }

    // Power Hour tab counts
    if ($('#powerCountAll')) $('#powerCountAll').textContent = totalUrgent + speedLeads.length;
    if ($('#powerCountHot')) $('#powerCountHot').textContent = speedLeads.length;
    if ($('#powerCountClosings')) $('#powerCountClosings').textContent = dealsInfo.active.length;
    if ($('#powerCountSphere')) $('#powerCountSphere').textContent = coolingSphere.length;

    // Speed-to-Lead panel
    const stlPanel = $('#speedToLeadPanel');
    if (stlPanel) {
      stlPanel.hidden = speedLeads.length === 0 && state.powerTab !== 'hot';
      if ($('#speedLeadBadge')) $('#speedLeadBadge').textContent = `${speedLeads.length} new`;
      $('#speedToLeadList').innerHTML = speedLeads.length ? speedLeads.slice(0, 6).map(c => {
        const createdDays = quietDaysFor(c);
        return `<div class="list-item"><div class="list-main">
          <div class="row-head">
            <button type="button" class="queue-title" data-open-contact="${c.id}">${esc(c.first_name)} ${esc(c.last_name)}</button>
            <span class="pulse-pill fresh">${createdDays === 0 ? 'Today' : `${createdDays}d waiting`}</span>
          </div>
          <span>${esc(c.type)}${c.source ? ' · ' + esc(c.source) : ''}${c.phone ? ' · ' + esc(c.phone) : ''}</span>
          <div class="item-actions">
            <button type="button" class="primary chip-btn" data-outreach-contact="${c.id}" data-outreach-script="speed-lead">Intro text</button>
            ${quickReachLinks(c)}
            <button type="button" class="ghost chip-btn" data-open-contact="${c.id}">Open</button>
          </div>
        </div></div>`;
      }).join('') : '<p class="empty">All new leads have been contacted. Great speed-to-lead.</p>';
    }

    // Closings Countdown panel
    const closingsEl = $('#closingsCountdown');
    if (closingsEl) {
      const sortedDeals = [...dealsInfo.active].sort((a, b) => {
        const da = a.closing_date || a.inspection_date || a.appraisal_date || '9999-12-31';
        const db = b.closing_date || b.inspection_date || b.appraisal_date || '9999-12-31';
        return da.localeCompare(db);
      });
      closingsEl.innerHTML = sortedDeals.length ? sortedDeals.slice(0, 5).map(d => {
      const badges = [
        d.closing_date ? countdownLabel('Closing', d.closing_date, d.stage) : null,
        d.inspection_date ? countdownLabel('Inspection', d.inspection_date, d.stage) : null,
        d.appraisal_date ? countdownLabel('Appraisal', d.appraisal_date, d.stage) : null,
      ].filter(Boolean);
        const gci = Math.round((Number(d.price) || 0) * ((Number(d.commission_rate) || 0) / 100));
        return `<div class="list-item"><div class="list-main">
          <div class="row-head">
            <button type="button" class="queue-title" data-edit-deal="${d.id}">${esc(d.title)}</button>
            <span class="pill ${stagePillClass(d.stage)}">${esc(d.stage)}</span>
          </div>
          <span>${esc(d.side)}${d.contact_name ? ' · ' + esc(d.contact_name) : ''}${d.price ? ' · ' + formatMoney(d.price) : ''}${gci ? ' (' + formatMoney(gci) + ' GCI)' : ''}</span>
          ${badges.length ? `<div class="deal-dates" style="margin-top:6px">${badges.map(b => `<span class="date-tag ${b.cls}">${esc(b.text)}</span>`).join('')}</div>` : ''}
        </div></div>`;
      }).join('') : '<p class="empty">No active transactions yet. <button type="button" class="link" id="emptyNewDeal">Add your first deal</button></p>';
    }

    // Sphere Check-ins panel
    const sphereEl = $('#sphereCheckins');
    if (sphereEl) {
      sphereEl.innerHTML = coolingSphere.length ? coolingSphere.slice(0, 5).map(c => {
        const q = quietDaysFor(c);
        return `<div class="list-item"><div class="list-main">
          <div class="row-head">
            <button type="button" class="queue-title" data-open-contact="${c.id}">${esc(c.first_name)} ${esc(c.last_name)}</button>
            <span class="pulse-pill ${q >= 30 ? 'due' : 'cooling'}">${q}d quiet</span>
          </div>
          <span>${esc(c.type)} · ${esc(c.stage)}</span>
          <div class="item-actions">
            <button type="button" class="ghost chip-btn" data-outreach-contact="${c.id}" data-outreach-script="${c.type === 'Past Client' ? 'sphere' : 'cooling'}">Quick check-in</button>
            <button type="button" class="ghost chip-btn" data-open-contact="${c.id}">Open</button>
          </div>
        </div></div>`;
      }).join('') : '<p class="empty">Every active relationship has been touched in the last 14 days.</p>';
    }

    applyPowerTabVisibility();
    bind10xHandlers();
  }

  function applyPowerTabVisibility() {
    const tab = state.powerTab || 'all';
    const show = (id, visible) => { const el = $('#' + id); if (el) el.hidden = !visible; };
    if (tab === 'all') {
      const hasSpeed = state.todayContacts.some(c => !c.archived && c.stage === 'New' && !c.last_contact_at);
      show('speedToLeadPanel', hasSpeed);
      show('overdueTasksPanel', true);
      show('todayTasksPanel', true);
      show('upcomingTasksPanel', true);
      show('closingsPanel', true);
      show('spherePanel', true);
      show('occasionsPanel', true);
      show('recentContactsPanel', true);
      show('todayCampaignsPanel', true);
    } else if (tab === 'hot') {
      show('speedToLeadPanel', true);
      show('overdueTasksPanel', true);
      show('todayTasksPanel', false);
      show('upcomingTasksPanel', false);
      show('closingsPanel', false);
      show('spherePanel', false);
      show('occasionsPanel', false);
      show('recentContactsPanel', true);
      show('todayCampaignsPanel', false);
    } else if (tab === 'closings') {
      show('speedToLeadPanel', false);
      show('overdueTasksPanel', false);
      show('todayTasksPanel', true);
      show('upcomingTasksPanel', true);
      show('closingsPanel', true);
      show('spherePanel', false);
      show('occasionsPanel', false);
      show('recentContactsPanel', false);
      show('todayCampaignsPanel', false);
    } else if (tab === 'sphere') {
      show('speedToLeadPanel', false);
      show('overdueTasksPanel', false);
      show('todayTasksPanel', false);
      show('upcomingTasksPanel', false);
      show('closingsPanel', false);
      show('spherePanel', true);
      show('occasionsPanel', true);
      show('recentContactsPanel', false);
      show('todayCampaignsPanel', true);
    }
  }

  // --- Visual Pipeline & Deals Workspace ---
  function renderPipeline() {
    const board = $('#pipelineBoard');
    if (!board) return;
    const stats = computeActiveDealStats();
    $('#pipeActiveCount').textContent = stats.active.length;
    $('#pipeSideSplit').textContent = `${stats.buyers} buyer${stats.buyers === 1 ? '' : 's'} · ${stats.sellers} seller${stats.sellers === 1 ? '' : 's'}`;
    $('#pipeVolume').textContent = formatMoney(stats.volume, true);
    $('#pipeGci').textContent = formatMoney(stats.gci);
    $('#pipeClosingSoon').textContent = stats.closingSoon.length;

    const q = ($('#pipelineSearch')?.value || '').trim().toLowerCase();
    const sideFilter = $('#pipelineSideFilter')?.value || '';
    const filtered = (state.deals || []).filter(d => {
      if (d.archived) return false;
      if (sideFilter && d.side !== sideFilter) return false;
      if (q) {
        const hay = `${d.title} ${d.property_address} ${d.target_area} ${d.contact_name} ${d.notes}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    board.innerHTML = DEAL_STAGES.map(stage => {
      const colDeals = filtered.filter(d => d.stage === stage);
      const colVol = colDeals.reduce((s, d) => s + (Number(d.price) || 0), 0);
      return `<section class="pipeline-col" data-drop-stage="${esc(stage)}">
        <div class="pipeline-col-head">
          <h3>${esc(stage)}</h3>
          <span class="pipeline-col-meta">${colDeals.length}${colVol ? ' · ' + formatMoney(colVol, true) : ''}</span>
        </div>
        ${colDeals.length ? colDeals.map(dealCardHtml).join('') : '<p class="empty" style="font-size:.8rem">Drop a deal here or add one.</p>'}
      </section>`;
    }).join('');

    bindPipelineInteractions();
  }

  function dealCardHtml(d) {
    const gci = Math.round((Number(d.price) || 0) * ((Number(d.commission_rate) || 0) / 100));
    const dates = [
      d.inspection_date ? countdownLabel('Insp', d.inspection_date, d.stage) : null,
      d.appraisal_date ? countdownLabel('Appr', d.appraisal_date, d.stage) : null,
      d.closing_date ? countdownLabel('Close', d.closing_date, d.stage) : null,
    ].filter(Boolean);
    return `<article class="deal-card" draggable="true" data-deal-id="${d.id}">
      <div class="deal-card-top">
        <span class="deal-title">${esc(d.title)}</span>
        <span class="pill ${d.side === 'Seller' ? 'stage-contract' : d.side === 'Buyer' ? '' : 'stage-new'}">${esc(d.side)}</span>
      </div>
      ${d.property_address || d.target_area ? `<div class="deal-sub">${esc(d.property_address || d.target_area)}</div>` : ''}
      ${d.contact_id ? `<div class="deal-sub"><button type="button" class="link" data-open-contact="${d.contact_id}" style="padding:0;font-size:.82rem">${esc(d.contact_name || 'View client')}</button></div>` : ''}
      ${d.price ? `<div class="deal-money"><span class="deal-price">${formatMoney(d.price)}</span><span class="deal-gci">${gci ? formatMoney(gci) + ' GCI' : ''}</span></div>` : ''}
      ${dates.length ? `<div class="deal-dates">${dates.map(b => `<span class="date-tag ${b.cls}">${esc(b.text)}</span>`).join('')}</div>` : ''}
      <div class="deal-actions">
        <select class="deal-stage-select" data-move-deal="${d.id}" aria-label="Move ${esc(d.title)} to stage">
          ${DEAL_STAGES.map(s => `<option value="${esc(s)}"${s === d.stage ? ' selected' : ''}>${esc(s)}</option>`).join('')}
        </select>
        <button type="button" class="ghost chip-btn" data-edit-deal="${d.id}">Edit</button>
        ${d.contact_id ? `<button type="button" class="ghost chip-btn" data-outreach-contact="${d.contact_id}" data-outreach-script="${d.stage === 'Under Contract' || d.stage === 'Closing' ? 'under-contract' : ''}">Text</button>` : ''}
      </div>
    </article>`;
  }

  async function moveDealStage(dealId, nextStage) {
    const deal = state.deals.find(d => Number(d.id) === Number(dealId));
    if (!deal || deal.stage === nextStage) return;
    const prevStage = deal.stage;
    deal.stage = nextStage;
    renderPipeline();
    renderToday();
    try {
      const updated = await api(`/api/deals/${dealId}`, { method: 'PATCH', body: JSON.stringify({ stage: nextStage }) });
      Object.assign(deal, updated);
      notify(`Moved "${deal.title}" to ${nextStage}`);
    } catch (err) {
      deal.stage = prevStage;
      renderPipeline();
      renderToday();
      notify(err.message, true);
    }
  }

  function bindPipelineInteractions() {
    let draggedId = null;
    $$('.deal-card[draggable="true"]').forEach(card => {
      card.ondragstart = e => {
        draggedId = Number(card.dataset.dealId);
        card.classList.add('dragging');
        e.dataTransfer?.setData('text/plain', String(draggedId));
      };
      card.ondragend = () => {
        card.classList.remove('dragging');
        $$('.pipeline-col.drag-over').forEach(c => c.classList.remove('drag-over'));
      };
    });
    $$('.pipeline-col').forEach(col => {
      col.ondragover = e => { e.preventDefault(); col.classList.add('drag-over'); };
      col.ondragleave = () => col.classList.remove('drag-over');
      col.ondrop = e => {
        e.preventDefault();
        col.classList.remove('drag-over');
        const id = draggedId || Number(e.dataTransfer?.getData('text/plain'));
        if (id) moveDealStage(id, col.dataset.dropStage);
      };
    });
    $$('[data-move-deal]').forEach(sel => {
      sel.onchange = () => moveDealStage(Number(sel.dataset.moveDeal), sel.value);
    });
    bindDeskActions();
    bind10xHandlers();
  }

  // --- Contacts Smart Segments & Instant Filtering ---
  function matchesSegment(c, seg) {
    if (seg === 'all') return true;
    if (seg === 'hot') return c.stage === 'New' || (c.next_follow_up_at && CrmToday.day(c.next_follow_up_at, state.timeZone) <= deskDay());
    if (seg === 'buyers') return c.type === 'Buyer' && ['New', 'Nurturing', 'Active', 'Under Contract'].includes(c.stage);
    if (seg === 'sellers') return c.type === 'Seller' && ['New', 'Nurturing', 'Active', 'Under Contract'].includes(c.stage);
    if (seg === 'contract') return c.stage === 'Under Contract';
    if (seg === 'cooling') { const q = quietDaysFor(c); return q !== null && q >= 14 && c.stage !== 'Inactive'; }
    if (seg === 'past') return c.type === 'Past Client' || c.stage === 'Closed';
    if (seg === 'referrals') return c.type === 'Referral Partner';
    return true;
  }

  function updateSegmentCounts() {
    const base = state.todayContacts.filter(c => !c.archived);
    for (const seg of ['all', 'hot', 'buyers', 'sellers', 'contract', 'cooling', 'past', 'referrals']) {
      const el = $(`[data-seg-count="${seg}"]`);
      if (el) el.textContent = base.filter(c => matchesSegment(c, seg)).length;
    }
  }

  function renderContactsFast() {
    updateSegmentCounts();
    const q = ($('#contactSearch')?.value || '').trim().toLowerCase();
    const stage = $('#stageFilter')?.value || '';
    const type = $('#typeFilter')?.value || '';
    const quietMin = Number($('#ageFilter')?.value || 0);
    const sort = $('#sortFilter')?.value || 'updated';
    const seg = state.activeSegment || 'all';

    let list = state.todayContacts.filter(c => {
      if (c.archived) return false;
      if (!matchesSegment(c, seg)) return false;
      if (stage && c.stage !== stage) return false;
      if (type && c.type !== type) return false;
      if (quietMin) {
        const days = quietDaysFor(c);
        if (days === null || days < quietMin) return false;
      }
      if (q) {
        const hay = `${c.first_name} ${c.last_name} ${c.email} ${c.phone} ${c.street_address} ${c.address_line_2} ${c.city} ${c.state} ${c.postal_code} ${c.source} ${c.notes}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    if (sort === 'name') {
      list.sort((a, b) => `${a.first_name} ${a.last_name}`.localeCompare(`${b.first_name} ${b.last_name}`));
    } else if (sort === 'followup') {
      list.sort((a, b) => {
        if (!a.next_follow_up_at && !b.next_follow_up_at) return String(b.updated_at).localeCompare(String(a.updated_at));
        if (!a.next_follow_up_at) return 1;
        if (!b.next_follow_up_at) return -1;
        return String(a.next_follow_up_at).localeCompare(String(b.next_follow_up_at));
      });
    } else if (sort === 'quiet') {
      list.sort((a, b) => (quietDaysFor(b) || 0) - (quietDaysFor(a) || 0));
    } else {
      list.sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')));
    }

    state.contacts = list;
    state.contactsLimit = 50;
    renderContactsTable10x();
  }

  function renderContactsTable10x() {
    const contacts = state.contacts;
    const total = contacts.length;
    const shown = contacts.slice(0, state.contactsLimit);
    $('#clearContactFilters').hidden = !hasActiveContactFilters();
    $('#contactsCount').textContent = total
      ? (shown.length < total ? `Showing 1–${shown.length.toLocaleString()} of ${total.toLocaleString()} contacts` : `${total.toLocaleString()} contact${total === 1 ? '' : 's'}`)
      : '0 contacts matching filters';

    $('#contactRows').innerHTML = shown.map(c => {
      const addr = address(c);
      const pulse = pulseFor(c);
      const dial = cleanDial(c.phone);
      return `<tr data-id="${c.id}">
        <td><div class="contact-name-cell"><span class="avatar">${esc(initials(c))}</span><div><strong>${esc(c.first_name)} ${esc(c.last_name)}</strong>${addr ? `<span class="contact-sub">${esc(addr)}</span>` : c.source ? `<span class="contact-sub">${esc(c.source)}</span>` : ''}</div></div></td>
        <td><span class="pill ${stagePillClass(c.stage)}">${esc(c.stage)}</span><span class="contact-sub">${esc(c.type)}</span></td>
        <td><span class="pulse-pill ${pulse.cls}">${esc(pulse.label)}</span><span class="contact-sub">${lastContactBadge(c)}</span></td>
        <td>${date(c.next_follow_up_at)}</td>
        <td>${esc(c.phone || c.email || '—')}${c.phone && c.email ? `<span class="contact-sub">${esc(c.email)}</span>` : ''}</td>
        <td><div class="row-actions">
          ${dial ? `<a class="icon-btn" href="tel:${encodeURIComponent(dial)}" title="Call ${esc(c.first_name)}">Call</a>` : ''}
          ${dial ? `<a class="icon-btn" href="sms:${encodeURIComponent(dial)}" title="Text ${esc(c.first_name)}">Text</a>` : ''}
          ${c.email ? `<a class="icon-btn" href="mailto:${encodeURIComponent(c.email)}" title="Email ${esc(c.first_name)}">Email</a>` : ''}
          <button type="button" class="icon-btn" data-outreach-id="${c.id}" title="Quick personalized script">Script</button>
          <button type="button" class="icon-btn" data-edit="${c.id}" title="Edit details">Edit</button>
        </div></td>
      </tr>`;
    }).join('');

    // Mobile cards
    const mobileEl = $('#mobileContactCards');
    if (mobileEl) {
      mobileEl.innerHTML = shown.length ? shown.map(c => {
        const pulse = pulseFor(c);
        const dial = cleanDial(c.phone);
        return `<article class="mobile-contact-card" data-mobile-contact="${c.id}">
          <div class="mobile-contact-top">
            <div class="contact-name-cell">
              <span class="avatar">${esc(initials(c))}</span>
              <div>
                <strong>${esc(c.first_name)} ${esc(c.last_name)}</strong>
                <span class="contact-sub">${esc(c.type)} · ${esc(c.stage)}${c.phone ? ' · ' + esc(c.phone) : ''}</span>
              </div>
            </div>
            <span class="pulse-pill ${pulse.cls}">${esc(pulse.label)}</span>
          </div>
          <div class="mobile-contact-actions">
            ${dial ? `<a class="icon-btn" href="tel:${encodeURIComponent(dial)}">Call</a>` : ''}
            ${dial ? `<a class="icon-btn" href="sms:${encodeURIComponent(dial)}">Text</a>` : ''}
            <button type="button" class="icon-btn" data-outreach-contact="${c.id}">Script</button>
            <button type="button" class="icon-btn" data-open-contact="${c.id}">Open</button>
          </div>
        </article>`;
      }).join('') : `<div class="panel empty">${$('#contactStatus').value === '1' ? 'No deleted contacts match these filters.' : 'No contacts match these filters.'}</div>`;
    }

    $('#contactsEmpty').style.display = total ? 'none' : 'block';
    $('#contactsEmpty').textContent = $('#contactStatus').value === '1' ? 'No deleted contacts match these filters.' : 'No contacts match these filters. Add a contact or clear the filters.';
    const remaining = total - shown.length;
    $('#contactsPager').hidden = remaining <= 0;
    if (remaining > 0) {
      $('#contactsShowMore').textContent = `Show ${Math.min(50, remaining)} more`;
      $('#contactsShowAll').textContent = `Show all (${total.toLocaleString()})`;
    }
    bindDeskActions();
  }

  // --- Follow-ups View with Filter Tabs ---
  function renderFollowupsView() {
    const el = $('#taskList');
    if (!el) return;
    const tab = state.followupTab || 'open';
    const today = deskDay();
    const open = visibleTasks();
    if (tab === 'completed') {
      el.innerHTML = taskHtml10x(state.completedTasks || [], 'No completed reminders recorded yet.');
    } else if (tab === 'overdue') {
      const list = open.filter(t => t.due_at && CrmToday.day(t.due_at, state.timeZone) < today);
      el.innerHTML = taskHtml10x(list, 'Zero overdue reminders.');
    } else if (tab === 'today') {
      const list = open.filter(t => t.due_at && CrmToday.day(t.due_at, state.timeZone) === today);
      el.innerHTML = taskHtml10x(list, 'Nothing due today.');
    } else {
      el.innerHTML = taskHtml10x(open, 'No open reminders.');
    }
    bindDeskActions();
  }

  // --- Slide-Over Contact Intelligence Drawer ---
  function closeContactDrawer() {
    activeDrawerContactId = null;
    $('#contactDrawer')?.classList.remove('open');
    $('#contactDrawerBackdrop')?.classList.remove('open');
    $('#contactDrawer')?.setAttribute('aria-hidden', 'true');
  }

  async function openContactDrawer(contact) {
    if (!contact) return;
    activeDrawerContactId = Number(contact.id);
    renderDrawerShell(contact, drawerTimelineCache.get(activeDrawerContactId) || null);
    $('#contactDrawer').classList.add('open');
    $('#contactDrawerBackdrop').classList.add('open');
    $('#contactDrawer').setAttribute('aria-hidden', 'false');
    $('#closeContactDrawer')?.focus();
    try {
      const timeline = await api(`/api/contacts/${contact.id}/timeline`);
      drawerTimelineCache.set(Number(contact.id), timeline);
      if (activeDrawerContactId === Number(contact.id)) {
        const fresh = contactById(contact.id) || contact;
        renderDrawerShell(fresh, timeline);
      }
    } catch {
      try {
        const activities = await api(`/api/contacts/${contact.id}/activity`);
        const fallback = { activities, tasks: visibleTasks().filter(t => Number(t.contact_id) === Number(contact.id)), deals: dealsForContact(contact.id) };
        drawerTimelineCache.set(Number(contact.id), fallback);
        if (activeDrawerContactId === Number(contact.id)) renderDrawerShell(contactById(contact.id) || contact, fallback);
      } catch {
        const tlEl = $('#drawerTimeline');
        if (tlEl) tlEl.innerHTML = '<p class="empty">Could not load activity timeline.</p>';
      }
    }
  }

  function refreshOpenDrawer() {
    if (!activeDrawerContactId) return;
    const c = contactById(activeDrawerContactId);
    if (!c) { closeContactDrawer(); return; }
    renderDrawerShell(c, drawerTimelineCache.get(activeDrawerContactId) || null);
  }

  function renderDrawerShell(c, timeline) {
    const pulse = pulseFor(c);
    const dial = cleanDial(c.phone);
    const addr = address(c);
    $('#drawerName').textContent = `${c.first_name} ${c.last_name || ''}`.trim();
    $('#drawerPulse').className = `pulse-pill ${pulse.cls}`;
    $('#drawerPulse').textContent = pulse.label;
    $('#drawerMeta').textContent = [c.type, c.phone, c.email, addr].filter(Boolean).join(' · ') || 'No phone or email yet';

    const contactDeals = timeline?.deals || dealsForContact(c.id);
    const openTasks = (timeline?.tasks || state.tasks.filter(t => Number(t.contact_id) === Number(c.id))).filter(t => !t.completed_at);
    const doneTasks = (timeline?.tasks || []).filter(t => t.completed_at);
    const activities = timeline?.activities || [];

    $('#drawerBody').innerHTML = `
      <section class="drawer-section">
        <div class="drawer-quick-grid">
          ${dial ? `<a class="button primary chip-btn" href="tel:${encodeURIComponent(dial)}">Call</a>` : ''}
          ${dial ? `<a class="button ghost chip-btn" href="sms:${encodeURIComponent(dial)}">Text</a>` : ''}
          ${c.email ? `<a class="button ghost chip-btn" href="mailto:${encodeURIComponent(c.email)}">Email</a>` : ''}
          <button type="button" class="ghost chip-btn" id="drawerOutreachBtn">Quick Outreach</button>
          <button type="button" class="ghost chip-btn" id="drawerNewDealBtn">+ Deal</button>
          <button type="button" class="ghost chip-btn" id="drawerNewTaskBtn">+ Reminder</button>
          <button type="button" class="ghost chip-btn" id="drawerEditProfileBtn">Edit Profile</button>
        </div>
        <div class="form-grid" style="margin-top:12px">
          <div class="field">
            <label for="drawerStageSelect">Relationship stage</label>
            <select id="drawerStageSelect">
              ${['New', 'Nurturing', 'Active', 'Under Contract', 'Closed', 'Inactive'].map(s => `<option${s === c.stage ? ' selected' : ''}>${s}</option>`).join('')}
            </select>
          </div>
          <div class="field">
            <label>Next follow-up</label>
            <span style="padding:8px 2px;font-weight:650;font-size:.9rem">${c.next_follow_up_at ? date(c.next_follow_up_at) : 'Not scheduled'}</span>
          </div>
        </div>
        <div class="followup-pills" style="margin-top:8px">
          <span class="muted" style="font-size:.78rem">Schedule:</span>
          <button type="button" class="snooze-btn" data-drawer-followup="1">+1d</button>
          <button type="button" class="snooze-btn" data-drawer-followup="3">+3d</button>
          <button type="button" class="snooze-btn" data-drawer-followup="7">+7d</button>
          <button type="button" class="snooze-btn" data-drawer-followup="30">+30d</button>
          <input type="date" id="drawerFollowupDate" aria-label="Custom follow-up date" value="${c.next_follow_up_at ? String(c.next_follow_up_at).slice(0, 10) : ''}">
          ${c.next_follow_up_at ? '<button type="button" class="snooze-btn" id="drawerClearFollowup">Clear</button>' : ''}
        </div>
      </section>

      <section class="drawer-section">
        <div class="drawer-section-head"><h3>Log touchpoint</h3><span class="muted" style="font-size:.76rem">Updates last contact immediately</span></div>
        <div class="touch-composer">
          <div class="touch-kinds" id="drawerTouchKinds">
            ${['Call', 'Text', 'Email', 'Showing', 'Meeting', 'Note'].map((k, i) => `<button type="button" class="touch-kind${i === 0 ? ' active' : ''}" data-touch-kind="${k}">${k}</button>`).join('')}
          </div>
          <textarea id="drawerTouchText" rows="2" maxlength="5000" placeholder="Quick summary (e.g. Left voicemail about Oakwood listing, calling back Thu)…"></textarea>
          <div class="action-group">
            <button type="button" class="primary chip-btn" id="drawerLogTouchBtn">Log Call</button>
          </div>
        </div>
      </section>

      <section class="drawer-section">
        <div class="drawer-section-head"><h3>Deals (${contactDeals.length})</h3><button type="button" class="link" id="drawerAddDealLink">+ Add deal</button></div>
        ${contactDeals.length ? contactDeals.map(d => {
          const gci = Math.round((Number(d.price) || 0) * ((Number(d.commission_rate) || 0) / 100));
          return `<div class="list-item"><div class="list-main">
            <div class="row-head">
              <button type="button" class="queue-title" data-edit-deal="${d.id}">${esc(d.title)}</button>
              <span class="pill ${stagePillClass(d.stage)}">${esc(d.stage)}</span>
            </div>
            <span>${esc(d.side)}${d.price ? ' · ' + formatMoney(d.price) : ''}${gci ? ' (' + formatMoney(gci) + ' GCI)' : ''}${d.closing_date ? ' · Closes ' + date(d.closing_date) : ''}</span>
          </div></div>`;
        }).join('') : '<p class="empty">No deals linked yet.</p>'}
      </section>

      <section class="drawer-section">
        <div class="drawer-section-head"><h3>Open reminders (${openTasks.length})</h3></div>
        ${taskHtml10x(openTasks, 'No open reminders for this contact.')}
      </section>

      <section class="drawer-section">
        <div class="drawer-section-head"><h3>History &amp; notes</h3></div>
        <div id="drawerTimeline">
          ${c.notes ? `<div class="timeline-item"><div class="timeline-meta"><strong>Profile notes</strong><span>Saved on contact</span></div><p>${esc(c.notes)}</p></div>` : ''}
          ${timeline === null ? '<p class="empty">Loading history…</p>' : (
            activities.map(a => `<div class="timeline-item"><div class="timeline-meta"><strong>${esc(a.kind)}</strong><span>${date(a.occurred_at)}</span></div><p>${esc(a.summary)}</p></div>`).join('') +
            doneTasks.slice(0, 8).map(t => `<div class="timeline-item"><div class="timeline-meta"><strong>Completed reminder</strong><span>${date(t.completed_at)}</span></div><p>${esc(t.title)}</p></div>`).join('') +
            (!activities.length && !doneTasks.length && !c.notes ? '<p class="empty">No touchpoints logged yet.</p>' : '')
          )}
        </div>
      </section>
    `;

    // Wire drawer controls
    let selectedKind = 'Call';
    $$('#drawerTouchKinds .touch-kind').forEach(b => {
      b.onclick = () => {
        selectedKind = b.dataset.touchKind;
        $$('#drawerTouchKinds .touch-kind').forEach(x => x.classList.toggle('active', x === b));
        $('#drawerLogTouchBtn').textContent = `Log ${selectedKind}`;
      };
    });

    $('#drawerOutreachBtn').onclick = () => openQuickOutreach(c);
    $('#drawerEditProfileBtn').onclick = () => openContact(c);
    $('#drawerNewTaskBtn').onclick = () => openModal('task', `Follow up with ${c.first_name}`, { contact_id: c.id });
    $('#drawerNewDealBtn').onclick = $('#drawerAddDealLink').onclick = () => openModal('deal', `New deal for ${c.first_name}`, { contact_id: c.id, side: c.type === 'Seller' ? 'Seller' : 'Buyer', title: `${c.first_name} ${c.last_name || ''}`.trim() + ' — ' + (c.type === 'Seller' ? 'Listing' : 'Purchase') });

    $('#drawerStageSelect').onchange = async e => {
      const nextStage = e.target.value;
      const prevStage = c.stage;
      c.stage = nextStage;
      renderToday();
      renderContactsFast();
      try {
        await api(`/api/contacts/${c.id}`, { method: 'PATCH', body: JSON.stringify({ stage: nextStage }) });
        notify(`Stage updated to ${nextStage}`);
      } catch (err) {
        c.stage = prevStage;
        e.target.value = prevStage;
        renderToday();
        renderContactsFast();
        notify(err.message, true);
      }
    };

    const setFollowup = async nextDate => {
      const prev = c.next_follow_up_at;
      c.next_follow_up_at = nextDate || null;
      renderToday();
      renderContactsFast();
      renderDrawerShell(c, drawerTimelineCache.get(Number(c.id)) || null);
      try {
        await api(`/api/contacts/${c.id}`, { method: 'PATCH', body: JSON.stringify({ next_follow_up_at: nextDate || '' }) });
        notify(nextDate ? `Follow-up set for ${date(nextDate)}` : 'Follow-up cleared');
      } catch (err) {
        c.next_follow_up_at = prev;
        renderToday();
        renderContactsFast();
        renderDrawerShell(c, drawerTimelineCache.get(Number(c.id)) || null);
        notify(err.message, true);
      }
    };

    $$('[data-drawer-followup]').forEach(b => {
      b.onclick = () => setFollowup(CrmToday.addDays(deskDay(), Number(b.dataset.drawerFollowup)));
    });
    if ($('#drawerFollowupDate')) $('#drawerFollowupDate').onchange = e => setFollowup(e.target.value);
    if ($('#drawerClearFollowup')) $('#drawerClearFollowup').onclick = () => setFollowup('');

    const submitTouch = async () => {
      const input = $('#drawerTouchText');
      const summary = input.value.trim();
      if (!summary) { input.focus(); return; }
      const btn = $('#drawerLogTouchBtn');
      if (btn.disabled) return;
      btn.disabled = true;
      const nowIso = new Date().toISOString();
      const prevLast = c.last_contact_at;
      const cached = drawerTimelineCache.get(Number(c.id)) || { activities: [], tasks: [], deals: dealsForContact(c.id) };
      const tempActivity = { id: -Date.now(), contact_id: c.id, kind: selectedKind, summary, occurred_at: nowIso };
      cached.activities = [tempActivity, ...(cached.activities || [])];
      drawerTimelineCache.set(Number(c.id), cached);
      c.last_contact_at = nowIso;
      input.value = '';
      renderDrawerShell(c, cached);
      renderToday();
      renderContactsFast();
      try {
        await api(`/api/contacts/${c.id}/activity`, { method: 'POST', body: JSON.stringify({ kind: selectedKind, summary }) });
        notify(`${selectedKind} logged`);
      } catch (err) {
        c.last_contact_at = prevLast;
        cached.activities = cached.activities.filter(a => a.id !== tempActivity.id);
        renderDrawerShell(c, cached);
        renderToday();
        renderContactsFast();
        notify(err.message, true);
      }
    };
    $('#drawerLogTouchBtn').onclick = submitTouch;
    $('#drawerTouchText').onkeydown = e => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') { e.preventDefault(); submitTouch(); }
    };

    bindDeskActions();
    bind10xHandlers();
  }

  // --- Fast Personalized Quick Outreach Engine ---
  function getProfile() {
    if (typeof DeskProfile !== 'undefined' && DeskProfile.read) return DeskProfile.read();
    return { display_name: 'Matt', signature: 'Matt' };
  }

  function buildOutreachScripts(c, deal) {
    const profile = getProfile();
    const first = c.first_name || 'there';
    const agent = profile.display_name || 'Matt';
    const sig = profile.signature || agent;
    const prop = deal?.property_address || address(c) || 'the property we discussed';
    const area = deal?.target_area || c.city || 'your target neighborhood';
    const lastTouch = c.last_contact_at ? date(c.last_contact_at) : 'our last note';
    const closingStr = deal?.closing_date ? date(deal.closing_date) : 'our upcoming closing';

    return [
      {
        id: 'speed-lead',
        label: 'Speed-to-Lead',
        subject: `Quick hello from ${agent}`,
        body: `Hi ${first} — this is ${agent}. Thanks for reaching out! Are you still thinking about ${area}, and would a quick 5-minute call later today or tomorrow work to talk through next steps?\n\n${sig}`,
      },
      {
        id: 'showing',
        label: 'After Showing',
        subject: `Your thoughts on ${prop}`,
        body: `Hi ${first}, great seeing you at ${prop}! Now that you've had a moment to think it over, what stood out most — and is there anything you'd like me to dig into before we plan our next move?\n\n${sig}`,
      },
      {
        id: 'seller-prep',
        label: 'Seller Check-in',
        subject: `Timing & comps for ${prop}`,
        body: `Hi ${first}, checking in on your timeline for ${prop}. I've been watching recent neighborhood sales in ${area} and would be glad to share a fresh value snapshot whenever you're ready.\n\n${sig}`,
      },
      {
        id: 'under-contract',
        label: 'Under Contract',
        subject: `Quick update on ${prop}`,
        body: `Hi ${first}, quick check-in on ${prop} as we head toward ${closingStr}. Everything is on my radar — let me know if any lender, inspection, or title questions have come up today.\n\n${sig}`,
      },
      {
        id: 'cooling',
        label: 'Warm Re-engage',
        subject: `Checking in, ${first}`,
        body: `Hi ${first}, hope you've been doing well since ${lastTouch}! No rush at all — just wanted to see if a move around ${area} is still on your radar for the next few months or if your plans shifted.\n\n${sig}`,
      },
      {
        id: 'sphere',
        label: 'Past Client / Sphere',
        subject: `Checking in from ${agent}`,
        body: `Hi ${first}, hope everything is going great at ${prop}! I was thinking about you today and wanted to say hello. If you ever want a quick local market update or a trusted contractor recommendation, I'm always a text away.\n\n${sig}`,
      },
      {
        id: 'occasion',
        label: 'Birthday / Anniversary',
        subject: `Happy milestone, ${first}!`,
        body: `Hi ${first}, wishing you a wonderful celebration! Hope this year brings you plenty of joy and great memories. Would love to catch up over coffee sometime soon.\n\n${sig}`,
      },
      {
        id: 'call-script',
        label: 'Call Talking Points',
        subject: `Call prep: ${first}`,
        body: `CALL PREP FOR ${first.toUpperCase()} (${c.type} · ${c.stage})\n• Warm opener: Reference ${lastTouch} / ${area}\n• Value check: Ask how their timeline or must-haves have shifted\n• Next step: Lock in one clear follow-up date before hanging up`,
      },
    ];
  }

  function openQuickOutreach(contact, opts = {}) {
    if (!contact) return;
    outreachContact = contact;
    const deal = primaryDealFor(contact.id);
    const scripts = buildOutreachScripts(contact, deal);
    const defaultScript = opts.script
      || (contact.stage === 'New' && !contact.last_contact_at ? 'speed-lead'
        : contact.stage === 'Under Contract' ? 'under-contract'
        : contact.type === 'Past Client' ? 'sphere'
        : contact.type === 'Seller' ? 'seller-prep'
        : (quietDaysFor(contact) || 0) >= 14 ? 'cooling'
        : 'showing');
    outreachScriptId = scripts.some(s => s.id === defaultScript) ? defaultScript : scripts[0].id;

    $('#outreachTitle').textContent = `Quick Outreach — ${contact.first_name} ${contact.last_name || ''}`.trim();
    $('#outreachRecipientMeta').textContent = [contact.type, contact.stage, contact.phone, contact.email].filter(Boolean).join(' · ');

    const renderTabs = () => {
      $('#outreachScripts').innerHTML = scripts.map(s => `<button type="button" class="outreach-tab${s.id === outreachScriptId ? ' active' : ''}" data-script-id="${s.id}">${esc(s.label)}</button>`).join('');
      const active = scripts.find(s => s.id === outreachScriptId) || scripts[0];
      $('#outreachSubject').value = active.subject;
      $('#outreachBody').value = active.body;
      syncOutreachLinks();
      $$('[data-script-id]').forEach(b => {
        b.onclick = () => { outreachScriptId = b.dataset.scriptId; renderTabs(); };
      });
    };

    const syncOutreachLinks = () => {
      const dial = cleanDial(contact.phone);
      const bodyText = $('#outreachBody').value;
      const subj = $('#outreachSubject').value;
      const smsLink = $('#outreachSmsLink');
      const mailLink = $('#outreachMailLink');
      if (dial) {
        smsLink.hidden = false;
        smsLink.href = `sms:${encodeURIComponent(dial)}?&body=${encodeURIComponent(bodyText)}`;
      } else {
        smsLink.hidden = true;
      }
      if (contact.email) {
        mailLink.hidden = false;
        mailLink.href = `mailto:${encodeURIComponent(contact.email)}?subject=${encodeURIComponent(subj)}&body=${encodeURIComponent(bodyText)}`;
      } else {
        mailLink.hidden = true;
      }
    };

    $('#outreachSubject').oninput = syncOutreachLinks;
    $('#outreachBody').oninput = syncOutreachLinks;

    $('#outreachCopy').onclick = async () => {
      try {
        await navigator.clipboard.writeText($('#outreachBody').value);
        notify('Message copied to clipboard');
      } catch {
        notify('Copy unavailable in this browser. Select the message to copy.', true);
      }
    };

    $('#outreachCopyLog').onclick = async () => {
      const msg = $('#outreachBody').value.trim();
      if (!msg) return;
      try { await navigator.clipboard.writeText(msg); } catch {}
      try {
        await api(`/api/contacts/${contact.id}/activity`, {
          method: 'POST',
          body: JSON.stringify({ kind: outreachScriptId === 'call-script' ? 'Call' : 'Text', summary: `Outreach (${outreachScriptId}): ${msg.slice(0, 400)}` }),
        });
        contact.last_contact_at = new Date().toISOString();
        drawerTimelineCache.delete(Number(contact.id));
        $('#outreachDialog').close();
        notify('Copied & logged touchpoint');
        renderToday();
        renderContactsFast();
        refreshOpenDrawer();
      } catch (err) {
        notify(err.message, true);
      }
    };

    $('#outreachSaveDraft').onclick = async () => {
      const subj = $('#outreachSubject').value.trim();
      const bodyText = $('#outreachBody').value.trim();
      if (!bodyText) return;
      try {
        const audience = typeof DeskTemplates !== 'undefined'
          ? DeskTemplates.recipient(contact, contact.first_name).audience
          : `Contact #${contact.id} | ${contact.first_name} ${contact.last_name || ''}`.trim();
        await api('/api/campaigns', {
          method: 'POST',
          body: JSON.stringify({
            name: `${scripts.find(s => s.id === outreachScriptId)?.label || 'Outreach'} — ${contact.first_name} ${contact.last_name || ''}`.trim().slice(0, 200),
            channel: 'Email',
            audience: audience.slice(0, 200),
            subject: subj.slice(0, 300),
            body: bodyText,
          }),
        });
        $('#outreachDialog').close();
        notify('Saved as campaign draft. Nothing sent.');
        await loadSummary();
      } catch (err) {
        notify(err.message, true);
      }
    };

    renderTabs();
    $('#outreachDialog').showModal();
  }

  // --- Universal Command Palette (Cmd/Ctrl+K) ---
  function buildPaletteItems(query) {
    const q = query.trim().toLowerCase();
    const items = [];
    const actions = [
      { group: 'Quick actions', title: '+ Quick lead capture', sub: 'Add a new lead + tomorrow reminder', run: () => openModal('quick_lead', 'Quick lead capture') },
      { group: 'Quick actions', title: '+ New deal', sub: 'Add a buyer or seller transaction to Pipeline', run: () => openModal('deal', 'New deal') },
      { group: 'Quick actions', title: '+ Add contact', sub: 'Create a full contact record', run: () => openModal('contact', 'Add contact') },
      { group: 'Quick actions', title: '+ Add reminder', sub: 'Schedule a follow-up task', run: () => openModal('task', 'Add reminder') },
      { group: 'Navigation', title: 'Go to Today (Power Hour)', sub: 'Daily queue, speed-to-lead, closings', run: () => go('today') },
      { group: 'Navigation', title: 'Go to Pipeline', sub: 'Visual deal board, volume & GCI', run: () => go('pipeline') },
      { group: 'Navigation', title: 'Go to Contacts', sub: 'Smart segments & relationship pulse', run: () => go('contacts') },
      { group: 'Navigation', title: 'Go to Follow-ups', sub: 'Open, overdue & completed tasks', run: () => go('followups') },
      { group: 'Navigation', title: 'Go to Campaigns', sub: 'Message templates & drafts', run: () => go('campaigns') },
      { group: 'Navigation', title: 'Go to Command Center', sub: 'Social engagement & research', run: () => go('command') },
      { group: 'Navigation', title: 'Go to Assistant', sub: 'Writing & follow-up helper', run: () => go('assistant') },
      { group: 'Navigation', title: 'Go to Help & Appearance', sub: 'Calendar feed, backup & themes', run: () => go('help') },
    ];

    const matchedContacts = state.todayContacts.filter(c => {
      if (c.archived) return false;
      if (!q) return true;
      return `${c.first_name} ${c.last_name} ${c.phone} ${c.email} ${c.city} ${c.stage} ${c.type}`.toLowerCase().includes(q);
    }).slice(0, q ? 8 : 5);
    for (const c of matchedContacts) {
      items.push({
        group: 'Contacts',
        title: `${c.first_name} ${c.last_name || ''}`.trim(),
        sub: `${c.type} · ${c.stage}${c.phone ? ' · ' + c.phone : ''}`,
        badge: pulseFor(c).label,
        run: () => openContactDrawer(c),
      });
    }

    const matchedDeals = (state.deals || []).filter(d => {
      if (d.archived) return false;
      if (!q) return true;
      return `${d.title} ${d.property_address} ${d.target_area} ${d.contact_name} ${d.stage}`.toLowerCase().includes(q);
    }).slice(0, q ? 6 : 3);
    for (const d of matchedDeals) {
      items.push({
        group: 'Pipeline deals',
        title: d.title,
        sub: `${d.side} · ${d.stage}${d.price ? ' · ' + formatMoney(d.price) : ''}`,
        badge: d.closing_date ? `Closes ${date(d.closing_date)}` : d.stage,
        run: () => { go('pipeline'); openModal('deal', `Edit ${d.title}`, d); },
      });
    }

    const matchedTasks = visibleTasks().filter(t => !q || `${t.title} ${t.contact_name || ''}`.toLowerCase().includes(q)).slice(0, q ? 5 : 3);
    for (const t of matchedTasks) {
      items.push({
        group: 'Open reminders',
        title: t.title,
        sub: `${t.contact_name ? t.contact_name + ' · ' : ''}${date(t.due_at)}`,
        run: () => { if (t.contact_id) { const c = contactById(t.contact_id); if (c) openContactDrawer(c); } else go('followups'); },
      });
    }

    for (const a of actions) {
      if (!q || `${a.title} ${a.sub}`.toLowerCase().includes(q)) items.push(a);
    }
    return items;
  }

  function renderPalette() {
    const query = $('#paletteInput').value;
    paletteItems = buildPaletteItems(query);
    if (paletteIndex >= paletteItems.length) paletteIndex = 0;
    const container = $('#paletteResults');
    if (!paletteItems.length) {
      container.innerHTML = '<p class="empty" style="padding:16px">No matching contacts, deals, tasks, or actions.</p>';
      $('#paletteCount').textContent = '0 results';
      return;
    }
    let lastGroup = '';
    container.innerHTML = paletteItems.map((item, idx) => {
      const heading = item.group !== lastGroup ? `<div class="palette-group">${esc(item.group)}</div>` : '';
      lastGroup = item.group;
      return `${heading}<button type="button" class="palette-item${idx === paletteIndex ? ' selected' : ''}" data-palette-idx="${idx}" role="option" aria-selected="${idx === paletteIndex}"><div><strong>${esc(item.title)}</strong><small>${esc(item.sub)}</small></div>${item.badge ? `<span class="pill">${esc(item.badge)}</span>` : ''}</button>`;
    }).join('');
    $('#paletteCount').textContent = `${paletteItems.length} match${paletteItems.length === 1 ? '' : 'es'}`;
    $$('[data-palette-idx]').forEach(btn => {
      btn.onclick = () => executePalette(Number(btn.dataset.paletteIdx));
      btn.onmouseenter = () => {
        paletteIndex = Number(btn.dataset.paletteIdx);
        $$('[data-palette-idx]').forEach(x => x.classList.toggle('selected', Number(x.dataset.paletteIdx) === paletteIndex));
      };
    });
  }

  function executePalette(idx) {
    const item = paletteItems[idx];
    if (!item) return;
    $('#cmdPalette').close();
    item.run();
  }

  function openCommandPalette() {
    const dlg = $('#cmdPalette');
    if (!dlg) return;
    if (dlg.open) { dlg.close(); return; }
    $('#paletteInput').value = '';
    paletteIndex = 0;
    renderPalette();
    dlg.showModal();
    $('#paletteInput').focus();
  }

  // --- Shared Handler Binding ---
  function bind10xHandlers() {
    $$('[data-edit-deal]').forEach(b => {
      b.onclick = () => {
        const d = state.deals.find(x => Number(x.id) === Number(b.dataset.editDeal));
        if (d) openModal('deal', `Edit ${d.title}`, d);
      };
    });
    $$('[data-bump-contact]').forEach(b => {
      b.onclick = async () => {
        const cid = Number(b.dataset.bumpContact);
        const days = Number(b.dataset.bumpDays);
        const c = contactById(cid);
        if (!c || b.disabled) return;
        b.disabled = true;
        const nextDue = CrmToday.addDays(deskDay(), days);
        const prev = c.next_follow_up_at;
        c.next_follow_up_at = nextDue;
        renderToday();
        try {
          await api(`/api/contacts/${cid}`, { method: 'PATCH', body: JSON.stringify({ next_follow_up_at: nextDue }) });
          notify(`Follow-up moved to ${date(nextDue)}`);
        } catch (err) {
          c.next_follow_up_at = prev;
          renderToday();
          notify(err.message, true);
        }
      };
    });
    if ($('#emptyNewDeal')) $('#emptyNewDeal').onclick = () => openModal('deal', 'New deal');
  }

  function onDeskUpdated() {
    updateSegmentCounts();
    renderFollowupsView();
    if (state.currentView === 'pipeline') renderPipeline();
    if (state.currentView === 'contacts' && $('#contactStatus')?.value === '0') renderContactsFast();
    if (activeDrawerContactId) refreshOpenDrawer();
  }

  // --- Initial Event Wiring ---
  $('#openCommandPalette')?.addEventListener('click', openCommandPalette);
  $('#sidebarPaletteBtn')?.addEventListener('click', openCommandPalette);
  $('#paletteInput')?.addEventListener('input', () => { paletteIndex = 0; renderPalette(); });
  $('#paletteInput')?.addEventListener('keydown', e => {
    if (e.key === 'ArrowDown') { e.preventDefault(); paletteIndex = (paletteIndex + 1) % Math.max(1, paletteItems.length); renderPalette(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); paletteIndex = (paletteIndex - 1 + Math.max(1, paletteItems.length)) % Math.max(1, paletteItems.length); renderPalette(); }
    else if (e.key === 'Enter') { e.preventDefault(); executePalette(paletteIndex); }
  });
  $('#cmdPalette')?.addEventListener('click', e => { if (e.target === $('#cmdPalette')) $('#cmdPalette').close(); });

  $('#closeContactDrawer')?.addEventListener('click', closeContactDrawer);
  $('#contactDrawerBackdrop')?.addEventListener('click', closeContactDrawer);
  $('#closeOutreach')?.addEventListener('click', () => $('#outreachDialog').close());

  $('#quickDealToday')?.addEventListener('click', () => openModal('deal', 'New deal'));
  $('#addDealBtn')?.addEventListener('click', () => openModal('deal', 'New deal'));
  $('#pipelineSearch')?.addEventListener('input', renderPipeline);
  $('#pipelineSideFilter')?.addEventListener('change', renderPipeline);

  $('#jumpCoolingContacts')?.addEventListener('click', () => {
    state.activeSegment = 'cooling';
    $$('[data-segment]').forEach(b => b.classList.toggle('active', b.dataset.segment === 'cooling'));
    go('contacts');
  });

  $$('[data-power-tab]').forEach(btn => {
    btn.onclick = () => {
      state.powerTab = btn.dataset.powerTab;
      $$('[data-power-tab]').forEach(b => {
        const active = b === btn;
        b.classList.toggle('active', active);
        b.setAttribute('aria-selected', String(active));
      });
      applyPowerTabVisibility();
    };
  });

  $$('[data-segment]').forEach(btn => {
    btn.onclick = () => {
      state.activeSegment = btn.dataset.segment;
      $$('[data-segment]').forEach(b => b.classList.toggle('active', b === btn));
      $('#contactStatus').value = '0';
      renderContactsFast();
    };
  });

  $$('[data-followup-tab]').forEach(btn => {
    btn.onclick = () => {
      state.followupTab = btn.dataset.followupTab;
      $$('[data-followup-tab]').forEach(b => {
        const active = b === btn;
        b.classList.toggle('active', active);
        b.setAttribute('aria-selected', String(active));
      });
      renderFollowupsView();
    };
  });

  // Mobile "More" menu sheet
  $('#mobileMoreBtn')?.addEventListener('click', () => $('#mobileMoreDialog')?.showModal());
  $('#closeMobileMore')?.addEventListener('click', () => $('#mobileMoreDialog')?.close());
  $$('[data-mobile-go]').forEach(b => {
    b.onclick = () => { $('#mobileMoreDialog')?.close(); go(b.dataset.mobileGo); };
  });
  $('#mobileMorePalette')?.addEventListener('click', () => { $('#mobileMoreDialog')?.close(); openCommandPalette(); });

  // Global keyboard shortcuts (Cmd/Ctrl+K, /, n, g+t/p/c/f, Esc)
  document.addEventListener('keydown', e => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      openCommandPalette();
      return;
    }
    if (e.key === 'Escape' && $('#contactDrawer')?.classList.contains('open')) {
      closeContactDrawer();
      return;
    }
    const tag = document.activeElement?.tagName;
    if (['INPUT', 'TEXTAREA', 'SELECT'].includes(tag) || document.querySelector('dialog[open]') || e.ctrlKey || e.metaKey || e.altKey) {
      pendingGoto = false;
      return;
    }
    if (e.key === '/') {
      e.preventDefault();
      go('contacts');
      setTimeout(() => $('#contactSearch')?.focus(), 40);
      return;
    }
    if (pendingGoto) {
      pendingGoto = false;
      clearTimeout(gotoTimer);
      const map = { t: 'today', p: 'pipeline', c: 'contacts', f: 'followups', m: 'campaigns', h: 'help' };
      if (map[e.key.toLowerCase()]) { e.preventDefault(); go(map[e.key.toLowerCase()]); }
      return;
    }
    if (e.key.toLowerCase() === 'g') {
      pendingGoto = true;
      clearTimeout(gotoTimer);
      gotoTimer = setTimeout(() => { pendingGoto = false; }, 800);
      return;
    }
    if (e.key.toLowerCase() === 'n') {
      e.preventDefault();
      openModal('quick_lead', 'Quick lead capture');
    }
  });

  globalThis.Desk10x = {
    onDeskUpdated,
    renderTodayExtras,
    renderPipeline,
    renderContactsFast,
    renderContactsTable10x,
    renderFollowupsView,
    taskHtml10x,
    todayHtml10x,
    openContactDrawer,
    closeContactDrawer,
    refreshOpenDrawer,
    openQuickOutreach,
    openCommandPalette,
    pulseFor,
    formatMoney,
    buildOutreachScripts,
  };
})();
