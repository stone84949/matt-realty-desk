let startHostedFollowup, startHostedCampaign, onCampaignSaved;
// Hosted-only writing assistant. The local Python assistant remains unchanged.
Promise.all([runtimeReady, templatesReady]).then(() => {
  if (runtime.hosted && runtime.assistant) installHostedAssistant();
}).catch(() => {});

function installHostedAssistant() {
  const view = $('#assistantView');
  view.innerHTML = `<div class="grid assistant-grid">
    <section class="panel">
      <p class="eyebrow">Private CRM assistant</p>
      <h2 id="aiRoleHeading">Realty Desk</h2>
      <p id="aiRoleDescription" class="muted">Help Matt understand client facts and choose his next move.</p>
      <div class="ai-roles" role="group" aria-label="Choose your helper">
        <button type="button" class="ghost" data-ai-role="realty">Realty Desk</button>
        <button type="button" class="ghost" data-ai-role="campaigns">Campaign Writer</button>
        <button type="button" class="ghost" data-ai-role="followup">Follow-up Coach</button>
      </div>
      <p class="muted">Answers and drafts only. Nothing is sent or changed. Selected contact notes are processed by Cloudflare AI. Leave contact blank for general questions.</p>
      <button type="button" class="ghost" id="aiUseTemplate">Use a message template</button>
      <div class="command-examples">
        <button type="button" data-ai-preset="today">Plan my day</button>
        <button type="button" data-ai-preset="summary">Summarize client</button>
        <button type="button" data-ai-preset="followup">Draft follow-up</button>
        <button type="button" data-ai-preset="newsletter">Draft newsletter</button>
        <button type="button" data-ai-preset="social">Create social posts</button>
        <button type="button" data-ai-preset="general">Ask anything</button>
      </div>
      <form id="hostedAssistantForm">
        <div class="field">
          <label for="aiPreset">Task</label>
          <select id="aiPreset">
            <option value="general">General assistant</option>
            <option value="today">Plan my day</option>
            <option value="summary">Summarize client</option>
            <option value="followup">Draft follow-up</option>
            <option value="newsletter">Draft newsletter</option>
            <option value="social">Create social posts</option>
          </select>
        </div>
        <div class="field">
          <label for="aiContact">Contact context (optional)</label>
          <input id="aiContactSearch" type="search" placeholder="Filter contacts by name or email…">
          <select id="aiContact"><option value="">No contact — use only my request</option></select>
        </div>
        <div class="field">
          <label for="aiPrompt">Your request</label>
          <textarea id="aiPrompt" rows="6" maxlength="2000" required placeholder="Ask a question or provide the facts for a draft."></textarea>
        </div>
        <button type="submit" class="primary" id="aiSubmit">Ask assistant</button>
        <p id="aiUsage" class="muted" role="status">Checking usage…</p>
      </form>
    </section>
    <section class="panel response">
      <p class="eyebrow">Review before using</p>
      <p id="aiSource" class="muted">No live market search. Verify facts before using a draft.</p>
      <div id="aiAnswer" role="status" aria-live="polite">Choose a task or ask a question. Plan my day reads reminders without AI usage.</div>
      <div id="aiNextMove" class="next-move" hidden></div>
      <div class="item-actions" id="aiResultActions">
        <button type="button" class="primary" id="aiSaveDraft" hidden>Review and save draft</button>
        <button type="button" class="ghost" id="aiCopyAnswer" hidden>Copy answer</button>
      </div>
    </section>
  </div>`;

  $('#aiUseTemplate').onclick = () => openTemplateLibrary($('#aiContact').value ? Number($('#aiContact').value) : null);
  let contactsCache = [], polishSeed = null, generatedDraft = null, lastAnswerText = '';

  $('#aiSaveDraft').onclick = () => {
    if (generatedDraft) openCampaignEditor({ ...generatedDraft, fromAssistant: true });
  };
  $('#aiCopyAnswer').onclick = async () => {
    if (!lastAnswerText) return;
    try {
      await navigator.clipboard.writeText(lastAnswerText);
      notify('Answer copied to clipboard');
    } catch {
      notify('Copy unavailable in this browser. Select the text to copy.', true);
    }
  };

  onCampaignSaved = saved => {
    generatedDraft = { ...saved };
    lastAnswerText = saved.body || '';
    $('#aiAnswer').textContent = saved.body;
    $('#aiSource').textContent = 'Saved draft; your reviewed wording. Nothing sent.';
    $('#aiSaveDraft').textContent = 'Review saved draft';
    $('#aiSaveDraft').hidden = false;
    $('#aiCopyAnswer').hidden = !lastAnswerText;
  };

  $('#aiContact').onchange = () => {
    polishSeed = null;
    generatedDraft = null;
    $('#aiSaveDraft').hidden = true;
  };

  function renderContactOptions(filterText = '') {
    const select = $('#aiContact');
    const current = select.value;
    const q = filterText.trim().toLowerCase();
    const matches = q
      ? contactsCache.filter(c => `${c.first_name} ${c.last_name} ${c.email || ''}`.toLowerCase().includes(q) || String(c.id) === current)
      : contactsCache;
    select.innerHTML = '<option value="">No contact — use only my request</option>' +
      matches.map(c => `<option value="${c.id}">${esc(c.first_name)} ${esc(c.last_name)}</option>`).join('');
    if (matches.some(c => String(c.id) === current)) select.value = current;
  }

  $('#aiContactSearch').oninput = e => renderContactOptions(e.target.value);

  const prompts = {
    today: 'Show my open reminders due today.',
    summary: 'Summarize the selected client notes and identify missing information.',
    followup: 'Draft a friendly concise follow-up using only the selected client notes.',
    newsletter: 'Draft a useful real estate newsletter from these facts: ',
    social: 'Create three social posts using only these supplied facts: ',
    general: '',
  };

  $$('[data-ai-preset]').forEach(b => b.onclick = () => {
    $('#aiPreset').value = b.dataset.aiPreset;
    $('#aiPrompt').value = prompts[b.dataset.aiPreset];
    $('#aiPrompt').focus();
    polishSeed = null;
    generatedDraft = null;
    $('#aiSaveDraft').hidden = true;
    showRole();
  });

  $('#aiPreset').onchange = () => {
    $('#aiPrompt').value = prompts[$('#aiPreset').value];
    polishSeed = null;
    generatedDraft = null;
    $('#aiSaveDraft').hidden = true;
    showRole();
  };

  async function contacts() {
    try {
      const rows = await api('/api/contacts');
      contactsCache = rows;
      renderContactOptions($('#aiContactSearch').value);
      return rows;
    } catch {
      $('#aiSource').textContent = 'Contact choices could not load. Retry opening Assistant.';
    }
  }

  startHostedFollowup = async (id, reason) => {
    const rows = await contacts();
    if (!rows || !rows.some(c => Number(c.id) === Number(id))) {
      throw new Error('Contact context could not load. Choose a contact in Assistant and retry.');
    }
    $('#aiContactSearch').value = '';
    renderContactOptions('');
    $('#aiPreset').value = 'followup';
    $('#aiContact').value = String(id);
    $('#aiPrompt').value = prompts.followup + (reason ? ' Reminder: ' + reason : '');
    $('#aiPrompt').focus();
    polishSeed = null;
    generatedDraft = null;
    $('#aiSaveDraft').hidden = true;
    showRole();
  };

  function showRole() {
    const preset = $('#aiPreset').value;
    const role = ['newsletter', 'social'].includes(preset) ? 'campaigns' : preset === 'followup' ? 'followup' : 'realty';
    const names = { realty: 'Realty Desk', campaigns: 'Campaign Writer', followup: 'Follow-up Coach' };
    $('#aiRoleHeading').textContent = names[role];
    $('#aiRoleDescription').textContent = {
      realty: 'Help Matt understand client facts and choose his next move.',
      campaigns: 'Write polished messages and campaigns using supplied facts.',
      followup: 'Prepare a personal check-in and a useful next step.',
    }[role];
    $$('[data-ai-role]').forEach(b => {
      b.classList.toggle('selected', b.dataset.aiRole === role);
      b.setAttribute('aria-pressed', String(b.dataset.aiRole === role));
    });
  }

  $$('[data-ai-role]').forEach(b => b.onclick = () => {
    $('#aiPreset').value = { realty: 'general', campaigns: 'newsletter', followup: 'followup' }[b.dataset.aiRole];
    $('#aiPrompt').value = prompts[$('#aiPreset').value];
    polishSeed = null;
    generatedDraft = null;
    $('#aiSaveDraft').hidden = true;
    showRole();
    $('#aiPrompt').focus();
  });
  showRole();

  startHostedCampaign = async (draft, id, seed) => {
    const prompt = 'Polish this draft in my preferred tone. Preserve its facts and do not add details. Keep the subject and message clear. Subject: ' + draft.subject + '\nMessage:\n' + draft.body;
    if (prompt.length > 2000) throw new Error('This draft is too long for the assistant. Shorten it in the template fields first.');
    if (id) {
      const rows = await contacts();
      if (!rows?.some(c => Number(c.id) === id)) throw new Error('Contact context could not load. Your template is still here.');
    }
    $('#aiContactSearch').value = '';
    renderContactOptions('');
    $('#aiPreset').value = seed?.channel === 'Social draft' ? 'social' : 'newsletter';
    $('#aiContact').value = id ? String(id) : '';
    $('#aiPrompt').value = prompt;
    polishSeed = seed ? { ...seed } : {
      name: 'Polished message draft',
      subject: draft.subject,
      channel: 'Email',
      audience: id ? DeskTemplates.recipient(contactsCache.find(c => Number(c.id) === id), '').audience : 'Individual draft — review recipient and permission',
    };
    showRole();
    $('#aiPrompt').focus();
  };

  function showUsage(u) {
    $('#aiUsage').textContent = `${u.used} of ${u.limit} shared AI attempts used today. Resets 00:00 UTC. Plan my day uses none. This app limit is separate from Cloudflare’s account allowance.`;
  }

  api('/api/assistant/usage').then(showUsage).catch(() => $('#aiUsage').textContent = 'Usage unavailable. Try again later.');
  contacts();
  $('[data-view="assistant"]').addEventListener('click', contacts);

  $('#hostedAssistantForm').onsubmit = async e => {
    e.preventDefault();
    const button = $('#aiSubmit');
    if (button.disabled) return;
    const preset = $('#aiPreset').value, contact = $('#aiContact').value;
    const selected = contactsCache.find(c => String(c.id) === contact);
    const seed = polishSeed ? { ...polishSeed } : selected ? {
      name: ('Message for ' + [selected.first_name, selected.last_name].filter(Boolean).join(' ')).slice(0, 200),
      audience: DeskTemplates.recipient(selected, '').audience,
    } : {};
    if (preset === 'social') seed.channel = 'Social draft';
    if (['summary', 'followup'].includes(preset) && !contact) {
      $('#aiAnswer').textContent = 'Choose a contact first.';
      return;
    }
    const controls = $$('#assistantView button,#assistantView select,#assistantView textarea,#assistantView input').map(control => [control, control.disabled]);
    controls.forEach(([control]) => control.disabled = true);
    button.disabled = true;
    generatedDraft = null;
    lastAnswerText = '';
    $('#aiSaveDraft').hidden = true;
    $('#aiCopyAnswer').hidden = true;
    $('#aiNextMove').hidden = true;
    $('#aiAnswer').textContent = preset === 'today' ? 'Reading your reminders…' : 'Preparing an answer…';
    try {
      const result = await api('/api/assistant', {
        method: 'POST',
        body: JSON.stringify({
          preset,
          prompt: $('#aiPrompt').value,
          profile: DeskProfile.read(),
          ...(contact && preset !== 'today' ? { contact_id: Number(contact) } : {}),
        }),
      });
      lastAnswerText = result.answer || '';
      $('#aiAnswer').textContent = result.answer + (result.truncated ? '\n\nAnswer reached the length limit. Ask for a shorter version.' : '');
      $('#aiNextMove').hidden = !result.next_move;
      $('#aiNextMove').textContent = result.next_move ? 'Next move: ' + result.next_move : '';
      $('#aiSource').textContent = result.source + ' · Review before using; nothing sent or changed.';
      $('#aiCopyAnswer').hidden = !lastAnswerText;
      showUsage(result);
      if (['newsletter', 'social', 'followup'].includes(preset)) {
        generatedDraft = buildAiDraft(result.answer, seed);
        $('#aiSaveDraft').textContent = generatedDraft.id ? 'Review changes to saved draft' : 'Review and save new draft';
        $('#aiSaveDraft').hidden = false;
      }
    } catch (error) {
      $('#aiNextMove').hidden = false;
      $('#aiNextMove').textContent = 'Next move: use a message template, or shorten the request and try again.';
      $('#aiAnswer').textContent = error.message;
      api('/api/assistant/usage').then(showUsage).catch(() => {});
    } finally {
      controls.forEach(([control, disabled]) => control.disabled = disabled);
      button.disabled = false;
    }
  };
}
