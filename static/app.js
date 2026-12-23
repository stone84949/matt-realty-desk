const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
let runtime=null;
const runtimeReady=detectRuntime();
async function detectRuntime(){const response=await fetch('/api/runtime',{credentials:'same-origin'});if(response.status===404){runtime={hosted:false,assistant:true,voice:true};return runtime}if(!response.ok)throw new Error('Unable to verify runtime. Sign in again or reload.');runtime=await response.json();return runtime}
const state = {
  contacts: [],
  tasks: [],
  completedTasks: [],
  deals: [],
  campaigns: [],
  occasions: [],
  importRows: [],
  todayContacts: [],
  timeZone: 'America/New_York',
  todayReady: false,
  contactRequest: 0,
  contactTypes: [],
  contactsLimit: 50,
  activeSegment: 'all',
  powerTab: 'all',
  followupTab: 'open',
  lastLoadedAt: 0,
  currentView: 'today',
  summary: null,
};
const savedTheme = localStorage.getItem('matt-realty-theme') || 'command';
document.documentElement.dataset.theme = savedTheme;
const esc = (v='') => String(v).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const date = v => {const day=CrmToday.day(v,state.timeZone);return day?new Date(day+'T12:00:00Z').toLocaleDateString([], {timeZone:'UTC',month:'short',day:'numeric',year:'numeric'}):'No date chosen'};
const deskDay = () => CrmToday.day(new Date().toISOString(),state.timeZone);
const address = c => [c.street_address,c.address_line_2,c.city,[c.state,c.postal_code].filter(Boolean).join(' ')].filter(Boolean).join(', ');
const cleanDial = v => String(v||'').replace(/[^\d+*#]/g,'');

function contactById(id){
  return state.todayContacts.find(c=>Number(c.id)===Number(id))||state.contacts.find(c=>Number(c.id)===Number(id))||null;
}

function quietDaysFor(c){
  const ref=c.last_contact_at||c.created_at;
  const day=CrmToday.day(ref,state.timeZone);
  if(!day)return null;
  const diff=Math.round((Date.parse(deskDay()+'T12:00:00Z')-Date.parse(day+'T12:00:00Z'))/86400000);
  return Math.max(0,diff);
}

function lastContactBadge(c){
  if(!c.last_contact_at){
    const days=quietDaysFor(c);
    if(days!==null&&days>=14)return `<span class="pill quiet-pill${days>=60?' cold':''}">Never · ${days}d</span>`;
    return '<span class="muted">Never</span>';
  }
  const days=quietDaysFor(c);
  if(days===0)return 'Today';
  if(days===1)return 'Yesterday';
  if(days!==null&&days>=14)return `<span class="pill quiet-pill${days>=60?' cold':''}">${days}d ago</span>`;
  return days!==null?`${days}d ago`:date(c.last_contact_at);
}

function quickReachLinks(c){
  if(!c)return '';
  const links=[];
  const dial=cleanDial(c.phone);
  if(dial){
    links.push(`<a class="button ghost chip-btn" href="tel:${encodeURIComponent(dial)}">Call</a>`);
    links.push(`<a class="button ghost chip-btn" href="sms:${encodeURIComponent(dial)}">Text</a>`);
  }
  if(c.email){
    links.push(`<a class="button ghost chip-btn" href="mailto:${encodeURIComponent(c.email)}">Email</a>`);
  }
  return links.join('');
}

function mailtoDraftHref(c){
  const match=/Contact #(\d+)/.exec(String(c.audience||''));
  const contact=match?contactById(match[1]):null;
  const to=contact?.email?encodeURIComponent(contact.email):'';
  const params=[];
  if(c.subject)params.push('subject='+encodeURIComponent(c.subject));
  if(c.body)params.push('body='+encodeURIComponent(c.body));
  return `mailto:${to}${params.length?'?'+params.join('&'):''}`;
}

async function api(path, options={}) {
  await runtimeReady;
  const res = await fetch(path, {credentials:'same-origin',headers:{'Content-Type':'application/json'}, ...options});
  const data = await res.json();
  if (!res.ok) {const error=new Error(data.error || 'Something went wrong');error.status=res.status;throw error}
  return data;
}
let noticeTimer=null;
function notify(message, bad=false){const n=$('#notice');n.textContent=message;n.className=bad?'error':'';n.style.display='block';clearTimeout(noticeTimer);noticeTimer=setTimeout(()=>n.style.display='none',3800)}

const VIEW_TITLES = {today:'Today',pipeline:'Pipeline',command:'Command Center',contacts:'Contacts',followups:'Follow-ups',campaigns:'Campaigns',assistant:'Assistant',help:'Help'};

function go(view){
  if(!VIEW_TITLES[view]) view='today';
  state.currentView = view;
  $$('.nav').forEach(b=>b.classList.toggle('active',b.dataset.view===view));
  $$('.view').forEach(v=>v.classList.toggle('active',v.id===view+'View'));
  $('#pageTitle').textContent=VIEW_TITLES[view];
  const stale = !state.todayReady || (Date.now() - state.lastLoadedAt > 30000);
  if(view==='command') globalThis.openCommandCenter?.();
  if(view==='today'){
    if(state.todayReady) renderToday();
    if(stale) loadSummary().catch(e=>notify(e.message,true));
  }
  if(view==='pipeline'){
    globalThis.Desk10x?.renderPipeline();
    if(stale) loadSummary().catch(e=>notify(e.message,true));
  }
  if(view==='contacts'){
    if($('#contactStatus').value==='0' && state.todayReady){
      globalThis.Desk10x?.renderContactsFast();
      if(stale) loadSummary().catch(e=>notify(e.message,true));
    } else {
      loadContacts().catch(e=>notify(e.message,true));
    }
  }
  if(view==='followups'){
    globalThis.Desk10x?.renderFollowupsView();
    if(stale) loadSummary().catch(e=>notify(e.message,true));
  }
  if(view==='campaigns'){
    if(state.todayReady) renderCampaignsList();
    if(stale) loadCampaigns().catch(e=>notify(e.message,true));
  }
}

async function loadSummary(){
 try{
  let desk = null;
  try {
    desk = await api('/api/desk');
  } catch (err) {
    if (err.status !== 404) throw err;
  }
  if (desk && desk.summary) {
    state.timeZone = desk.timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone;
    state.summary = desk.summary;
    state.tasks = Array.isArray(desk.tasks) ? desk.tasks : [];
    state.completedTasks = Array.isArray(desk.completedTasks) ? desk.completedTasks : [];
    state.todayContacts = Array.isArray(desk.contacts) ? desk.contacts : [];
    state.deals = Array.isArray(desk.deals) ? desk.deals : [];
    state.campaigns = Array.isArray(desk.campaigns) ? desk.campaigns : [];
    state.occasions = Array.isArray(desk.occasions) ? desk.occasions : [];
    if ($('#contactStatus')?.value === '0') state.contacts = state.todayContacts;
  } else {
    const [s,tasks,contacts,campaigns,occasions]=await Promise.all([
      api('/api/summary'),
      api('/api/tasks'),
      api('/api/contacts'),
      api('/api/campaigns'),
      api('/api/occasions?days=30').catch(()=>[])
    ]);
    state.timeZone=s.timeZone||Intl.DateTimeFormat().resolvedOptions().timeZone;
    state.summary=s;
    state.tasks=tasks;
    state.todayContacts=contacts;
    state.campaigns=campaigns;
    state.occasions=Array.isArray(occasions)?occasions:[];
    if ($('#contactStatus')?.value === '0') state.contacts = contacts;
  }
  state.todayReady=true;
  state.lastLoadedAt=Date.now();
  populateTypeFilter(state.todayContacts);
  $('#statContacts').textContent=state.summary.contacts;
  $('#statActive').textContent=state.summary.active;
  $('#dateLabel').textContent=new Date().toLocaleDateString([], {timeZone:state.timeZone,weekday:'long',month:'long',day:'numeric'});
  $('#deskTimezone').textContent=`${state.summary.contacts} active · ${state.timeZone.replaceAll('_',' ')}`;
  renderToday();
  globalThis.Desk10x?.onDeskUpdated();
 }catch(error){
  state.todayReady=false;
  for(const id of ['todayTasks','overdueTasks','upcomingTasks','upcomingOccasions','recentContacts','todayCampaigns']){
    const el=$('#'+id);
    if(el)el.textContent='Could not refresh this list. Reload to try again.';
  }
  $('#statDue').textContent='—';
  $('#statFollowups').textContent='—';
  throw error;
 }
}
function visibleTasks(){const ids=new Set(state.todayContacts.map(c=>Number(c.id)));return state.tasks.filter(t=>!t.completed_at&&(!t.contact_id||ids.has(Number(t.contact_id))))}
function populateTypeFilter(contacts){
 const select=$('#typeFilter'),current=select.value;
 state.contactTypes=[...new Set(['Prospect','Buyer','Seller','Past Client','Referral Partner','Vendor',...state.contactTypes,...contacts.map(c=>c.type).filter(Boolean),...(current?[current]:[])])].sort((a,b)=>a.localeCompare(b));
 select.innerHTML='<option value="">All relationship types</option>'+state.contactTypes.map(type=>`<option value="${esc(type)}">${esc(type)}</option>`).join('');select.value=current;
}
function hasActiveContactFilters(){
 return Boolean($('#contactSearch').value.trim()||$('#stageFilter').value||$('#typeFilter').value||$('#ageFilter').value||$('#contactStatus').value==='1'||$('#sortFilter').value!=='updated'||state.activeSegment!=='all');
}
function renderContactsTable(){
 if (globalThis.Desk10x?.renderContactsTable10x) {
   globalThis.Desk10x.renderContactsTable10x();
   return;
 }
 const contacts=state.contacts,total=contacts.length,shown=contacts.slice(0,state.contactsLimit);
 $('#clearContactFilters').hidden=!hasActiveContactFilters();
 $('#contactsCount').textContent=total
   ? (shown.length<total?`Showing 1–${shown.length.toLocaleString()} of ${total.toLocaleString()} contacts`:`${total.toLocaleString()} contact${total===1?'':'s'}`)
   : '0 contacts matching filters';
 $('#contactRows').innerHTML=shown.map(c=>{
   const addr=address(c);
   return `<tr data-id="${c.id}"><td><strong>${esc(c.first_name)} ${esc(c.last_name)}</strong>${addr?`<span class="contact-sub">${esc(addr)}</span>`:''}</td><td><span class="pill">${esc(c.stage)}</span></td><td>${lastContactBadge(c)}</td><td>${date(c.next_follow_up_at)}</td><td>${esc(c.phone||c.email||'—')}${c.phone&&c.email?`<span class="contact-sub">${esc(c.email)}</span>`:''}</td><td><div class="row-actions"><button type="button" class="ghost chip-btn" data-edit="${c.id}">Edit</button><button type="button" class="ghost chip-btn" data-archive="${c.id}">${c.archived?'Restore':'Delete'}</button></div></td></tr>`;
 }).join('');
 $('#contactsEmpty').style.display=total?'none':'block';
}
async function loadContacts(){
 if ($('#contactStatus').value === '0' && state.todayReady && globalThis.Desk10x?.renderContactsFast) {
   globalThis.Desk10x.renderContactsFast();
   return;
 }
 const request=++state.contactRequest;
 const params=new URLSearchParams({
   q:$('#contactSearch').value,
   stage:$('#stageFilter').value,
   type:$('#typeFilter').value,
   archived:$('#contactStatus').value,
   quiet_days:$('#ageFilter').value,
   sort:$('#sortFilter').value||'updated'
 });
 const contacts=await api(`/api/contacts?${params.toString()}`);
 if(request!==state.contactRequest)return;
 state.contacts=contacts;
 state.contactsLimit=50;
 populateTypeFilter(contacts);
 renderContactsTable();
}
async function loadTasks(){await loadSummary()}
function taskHtml(tasks,empty='No open reminders.'){
 if (globalThis.Desk10x?.taskHtml10x) return globalThis.Desk10x.taskHtml10x(tasks, empty);
 return tasks.length?tasks.map(t=>{
   const contact=t.contact_id?contactById(t.contact_id):null;
   return `<div class="list-item"><div class="list-main"><strong>${esc(t.title)}</strong><span>${t.contact_name?esc(t.contact_name)+' · ':''}${date(t.due_at)}${t.priority&&t.priority!=='Normal'?' · '+esc(t.priority)+' priority':''}</span><div class="item-actions">${t.contact_id?`<button type="button" class="primary chip-btn" data-open-contact="${t.contact_id}">Open</button>`:''}<button type="button" class="${t.contact_id?'ghost':'primary'} chip-btn" data-complete-task="${t.id}">Done</button><button type="button" class="ghost chip-btn" data-snooze-task="${t.id}" data-snooze-days="1">Tomorrow</button><button type="button" class="ghost chip-btn" data-snooze-task="${t.id}" data-snooze-days="7">+1 wk</button>${quickReachLinks(contact)}${t.contact_id?`<button type="button" class="ghost chip-btn" data-draft-contact="${t.contact_id}" data-reason="${esc(t.title)}">Draft</button>`:''}</div></div></div>`;
 }).join(''):`<p class="empty">${empty}</p>`;
}
function todayHtml(items,empty){
 if (globalThis.Desk10x?.todayHtml10x) return globalThis.Desk10x.todayHtml10x(items, empty);
 return items.map(item=>{
   if(item.kind==='task')return taskHtml([item]);
   const contact=contactById(item.contact_id);
   return `<div class="list-item"><div class="list-main"><strong>${esc(item.contact_name)}</strong><span>Contact follow-up · ${date(item.due_at)}</span><div class="item-actions"><button type="button" class="primary chip-btn" data-open-contact="${item.contact_id}">Open</button><button type="button" class="ghost chip-btn" data-complete-contact="${item.contact_id}">Done</button>${quickReachLinks(contact)}</div></div></div>`;
 }).join('')||`<p class="empty">${empty}</p>`;
}
function occasionsHtml(list){
 if(!list.length)return '<p class="empty">No birthdays or home anniversaries in the next 30 days. Add them on any contact.</p>';
 return list.map(o=>{
   const when=o.days_until===0?'Today!':o.days_until===1?'Tomorrow':`In ${o.days_until} days`;
   return `<div class="list-item"><div class="list-main"><div class="row-head"><strong>${esc(o.name)}</strong><span class="occ-badge${o.days_until===0?' today':''}">${esc(when)}</span></div><span>${esc(o.kind)} · ${date(o.date)}</span><div class="item-actions"><button type="button" class="ghost chip-btn" data-open-contact="${o.contact_id}">Open</button><button type="button" class="primary chip-btn" data-outreach-contact="${o.contact_id}" data-outreach-script="occasion">Send wish</button><button type="button" class="ghost chip-btn" data-occasion-draft="${o.contact_id}">Template</button></div></div></div>`;
 }).join('');
}
function renderToday(){
 if(!state.todayReady)return;
 const groups=CrmToday.groups(state.tasks,state.todayContacts,deskDay(),state.timeZone);
 $('#statDue').textContent=groups.today.length+groups.overdue.length;
 $('#statFollowups').textContent=groups.overdue.length;
 if($('#overdueBadge')) $('#overdueBadge').textContent=groups.overdue.length;
 if($('#todayBadge')) $('#todayBadge').textContent=groups.today.length;
 $('#todayTasks').innerHTML=todayHtml(groups.today,'All caught up for today.');
 $('#overdueTasks').innerHTML=todayHtml(groups.overdue,'Zero overdue follow-ups.');
 $('#upcomingTasks').innerHTML=todayHtml(groups.upcoming,'Nothing due in the next 7 days.');
 if($('#upcomingOccasions'))$('#upcomingOccasions').innerHTML=occasionsHtml(state.occasions);
 $('#unscheduledPanel').hidden=!groups.unscheduled.length;$('#unscheduledTasks').innerHTML=todayHtml(groups.unscheduled,'No undated reminders.');
 $('#recentContacts').innerHTML=state.todayContacts.slice(0,5).map(c=>`<div class="list-item"><div class="list-main"><div class="row-head"><strong>${esc(c.first_name)} ${esc(c.last_name)}</strong><span class="pill">${esc(c.stage)}</span></div><span>${esc(c.type)} · Updated ${date(c.updated_at)}</span><div class="item-actions"><button type="button" class="ghost chip-btn" data-open-contact="${c.id}">Open</button><button type="button" class="ghost chip-btn" data-outreach-contact="${c.id}">Outreach</button>${quickReachLinks(c)}</div></div></div>`).join('')||'<p class="empty">No contacts yet. Add your first contact to start.</p>';
 const drafts=state.campaigns.filter(c=>c.status==='Draft');$('#todayCampaigns').innerHTML=campaignGroups(drafts).slice(0,4).map(item=>{const c=item.rows[0];return `<div class="list-item"><div class="list-main"><strong>${item.group?'Group: '+item.rows.length+' personalized drafts':esc(c.name)}</strong><span>Saved draft · ${date(c.updated_at)}</span><div class="item-actions"><button type="button" class="ghost chip-btn" data-go="campaigns">Review drafts</button></div></div></div>`}).join('')||'<p class="empty">No campaign drafts awaiting review.</p>';
 globalThis.Desk10x?.renderTodayExtras(groups);
 bindDeskActions();
}
function bindDeskActions(){
 $$('[data-open-contact]').forEach(b=>b.onclick=()=>{const c=contactById(b.dataset.openContact);if(c){if(globalThis.Desk10x?.openContactDrawer)globalThis.Desk10x.openContactDrawer(c);else openContact(c)}});
 $$('[data-edit-contact]').forEach(b=>b.onclick=()=>{const c=contactById(b.dataset.editContact);if(c)openContact(c)});
 $$('[data-outreach-contact]').forEach(b=>b.onclick=()=>{const c=contactById(b.dataset.outreachContact);if(c)globalThis.Desk10x?.openQuickOutreach(c,{script:b.dataset.outreachScript||''})});
 $$('[data-complete-task]').forEach(b=>b.onclick=()=>completeTask({target:b}));
 $$('[data-reopen-task]').forEach(b=>b.onclick=()=>reopenTask(Number(b.dataset.reopenTask),b));
 $$('[data-snooze-task]').forEach(b=>b.onclick=()=>snoozeTask(Number(b.dataset.snoozeTask),Number(b.dataset.snoozeDays),b));
 $$('[data-complete-contact]').forEach(b=>b.onclick=()=>completeContactFollowup(b));
 $$('[data-draft-contact]').forEach(b=>{b.hidden=!(runtime?.hosted&&runtime.assistant);b.onclick=()=>draftFollowup(Number(b.dataset.draftContact),b.dataset.reason||'')});
 $$('[data-occasion-draft]').forEach(b=>b.onclick=()=>{if(typeof openTemplateLibrary==='function')openTemplateLibrary(Number(b.dataset.occasionDraft))});
 $$('#todayView [data-go]').forEach(b=>b.onclick=()=>go(b.dataset.go));
}
async function snoozeTask(taskId,days,button){
 if(button.disabled)return;button.disabled=true;
 const nextDue=CrmToday.addDays(deskDay(),days);
 const task=state.tasks.find(t=>Number(t.id)===Number(taskId));
 const prevDue=task?task.due_at:null;
 if(task){task.due_at=nextDue;renderToday();globalThis.Desk10x?.renderFollowupsView();globalThis.Desk10x?.refreshOpenDrawer?.();}
 try{
  await api(`/api/tasks/${taskId}`,{method:'PATCH',body:JSON.stringify({due_at:nextDue})});
  notify(`Reminder moved to ${date(nextDue)}`);
 }catch(err){
  if(task){task.due_at=prevDue;renderToday();globalThis.Desk10x?.renderFollowupsView();}
  button.disabled=false;notify(err.message,true);
 }
}
async function reopenTask(taskId,button){
 if(button.disabled)return;button.disabled=true;
 try{
  await api(`/api/tasks/${taskId}`,{method:'PATCH',body:JSON.stringify({completed:false})});
  notify('Reminder reopened');
  await loadSummary();
 }catch(err){
  button.disabled=false;notify(err.message,true);
 }
}
async function completeContactFollowup(button){
 if(button.disabled)return;button.disabled=true;
 try{await api(`/api/contacts/${button.dataset.completeContact}`,{method:'PATCH',body:JSON.stringify({next_follow_up_at:''})})}catch(error){notify(error.message,true);button.disabled=false;return}
 notify('Contact follow-up completed');
 if($('#modal').open&&Number($('#modalForm').dataset.id)===Number(button.dataset.completeContact)){
  const field=$('#modalForm [name="next_follow_up_at"]');if(field)field.value='';
  const saved=JSON.parse($('#modalForm').dataset.savedFields||'{}');saved.next_follow_up_at='';$('#modalForm').dataset.savedFields=JSON.stringify(saved);button.hidden=true;
 }
 try{await loadSummary()}catch{notify('Follow-up completed. Daily lists could not refresh; reload to retry.',true)}
}
async function draftFollowup(id,reason=''){
 if(!runtime?.hosted||!runtime.assistant||typeof startHostedFollowup!=='function'){notify('Draft assistance is unavailable. Your reminder is still saved.',true);return}
 go('assistant');try{await startHostedFollowup(id,reason)}catch(error){notify(error.message,true)}
}
async function completeTask(e){
 const btn=e.target.closest?e.target.closest('[data-complete-task]')||e.target:e.target;
 if(btn.disabled)return;btn.disabled=true;
 const taskId=Number(btn.dataset.completeTask);
 const prevTasks=[...state.tasks],prevCompleted=[...state.completedTasks];
 const idx=state.tasks.findIndex(t=>Number(t.id)===taskId);
 if(idx>=0){
   const [removed]=state.tasks.splice(idx,1);
   state.completedTasks.unshift({...removed,completed_at:new Date().toISOString()});
   renderToday();globalThis.Desk10x?.renderFollowupsView();globalThis.Desk10x?.refreshOpenDrawer?.();
 }
 try{
   await api(`/api/tasks/${taskId}`,{method:'PATCH',body:JSON.stringify({completed:true})});
   notify('Reminder completed');
   if($('#modal').open&&$('#modalForm').dataset.kind==='contact'){const c=state.todayContacts.find(c=>Number(c.id)===Number($('#modalForm').dataset.id));if(c)await showContactHistory(c)}
 }catch(err){
   state.tasks=prevTasks;state.completedTasks=prevCompleted;
   renderToday();globalThis.Desk10x?.renderFollowupsView();globalThis.Desk10x?.refreshOpenDrawer?.();
   btn.disabled=false;notify(err.message,true);
 }
}
function campaignGroups(rows){
 const groups=new Map(),items=[];for(const row of rows){const group=globalThis.CampaignAudience?.parseGroupAudience(row.audience);if(!group)items.push({rows:[row],group:false});else if(groups.has(group.batch))groups.get(group.batch).rows.push(row);else{const item={rows:[row],group:true};groups.set(group.batch,item);items.push(item)}}return items;
}
function campaignCard(c){
 const isEmail=c.channel==='Email';
 return `<article><span class="pill">${esc(c.status)}</span><h2>${esc(c.name)}</h2><p class="meta">${esc(c.channel)} · ${esc(displayAudience(c.audience))}</p><p>${esc(c.subject||'No subject yet')}</p><p class="draft-body">${esc(c.body||'No message saved yet.')}</p><div class="item-actions">${c.status==='Draft'?`<button type="button" class="primary chip-btn" data-edit-draft="${c.id}">Edit draft</button>`:''}${isEmail?`<a class="button ghost chip-btn" href="${esc(mailtoDraftHref(c))}">Open in email app</a>`:''}<button type="button" class="ghost chip-btn" data-copy-text="${c.id}">Copy text</button><button type="button" class="ghost chip-btn" data-copy-draft="${c.id}">Duplicate</button></div></article>`;
}
function renderCampaignsList(){
 $('#campaignList').innerHTML=state.campaigns.length?campaignGroups(state.campaigns).map(item=>item.group?`<details class="campaign-group"><summary><strong>Group drafts · ${item.rows.length} personalized messages</strong><span class="muted">Created ${date(item.rows[0].created_at)} · expand to review or edit each draft</span></summary><div class="cards">${item.rows.map(campaignCard).join('')}</div></details>`:campaignCard(item.rows[0])).join(''):'<div class="panel empty">No campaign drafts yet. Start with one useful monthly update.</div>';
 $$('[data-edit-draft]').forEach(b=>b.onclick=()=>openCampaignEditor(state.campaigns.find(c=>Number(c.id)===Number(b.dataset.editDraft)), 'Edit draft'));
 $$('[data-copy-draft]').forEach(b=>b.onclick=()=>{const draft=state.campaigns.find(c=>Number(c.id)===Number(b.dataset.copyDraft));openCampaignEditor({...draft,id:'',audience:detachGroupAudience(draft.audience),name:copyDraftName(draft.name)},'Create a copy')});
 $$('[data-copy-text]').forEach(b=>b.onclick=async()=>{const draft=state.campaigns.find(c=>Number(c.id)===Number(b.dataset.copyText));if(!draft)return;const text=[draft.subject?`Subject: ${draft.subject}`:'',draft.body||''].filter(Boolean).join('\n\n');try{await navigator.clipboard.writeText(text);notify('Draft copied to clipboard')}catch{notify('Copy unavailable. Open Edit draft to copy text.',true)}});
}
async function loadCampaigns(){
 state.campaigns=await api('/api/campaigns');
 renderCampaignsList();
}
function displayAudience(value){return globalThis.CampaignAudience?.audienceLabel(value)||value}
function detachGroupAudience(value){return globalThis.CampaignAudience?.individualAudience(value)||value}
function copyDraftName(name){return String(name||'Draft').slice(0,193)+' (copy)'}
function buildAiDraft(answer,seed={}){
 return {id:seed.id||'',name:seed.name||'Assistant message draft',subject:seed.subject||'',body:answer,channel:seed.channel||'Email',audience:seed.audience||'Individual draft — review recipient and permission',updated_at:seed.updated_at||''};
}
function openCampaignEditor(values,title='Review and save draft'){
 openModal('campaign',title,values);if(globalThis.CampaignAudience?.parseGroupAudience(values.audience)&&values.id){const audience=$('#modalForm [name="audience"]');audience.disabled=true;$('#modalForm [name="channel"]').disabled=true;audience.selectedOptions[0].textContent=displayAudience(values.audience)}$('#modalForm').dataset.aiReview=values.fromAssistant?'1':'';
 const actions=document.createElement('div');actions.className='item-actions';
 if(values.id){const copy=document.createElement('button');copy.type='button';copy.className='ghost';copy.textContent='Make a new copy';copy.onclick=()=>{const current=Object.fromEntries(new FormData($('#modalForm')).entries());openCampaignEditor({...values,...current,id:'',audience:detachGroupAudience(current.audience||values.audience),name:copyDraftName(current.name),fromAssistant:$('#modalForm').dataset.aiReview==='1'},'Review new copy')};actions.append(copy)}
 if(runtime?.hosted&&runtime.assistant){
  const polish=document.createElement('button');polish.type='button';polish.className='ghost';polish.textContent='Polish with Campaign Writer';actions.append(polish);
  polish.onclick=async()=>{
   const form=$('#modalForm'),current=Object.fromEntries(new FormData(form).entries());
   const seed={...values,...current,id:form.dataset.id?Number(form.dataset.id):'',updated_at:form.dataset.updatedAt||''};
   const controls=$$('#modalForm input,#modalForm select,#modalForm textarea,#modalForm button').map(control=>[control,control.disabled]);controls.forEach(([control])=>control.disabled=true);$('#modal').oncancel=e=>e.preventDefault();
   try{await startHostedCampaign(current,null,seed);$('#modal').close();go('assistant')}catch(error){notify(error.message,true)}finally{$('#modal').oncancel=null;controls.forEach(([control,disabled])=>control.disabled=disabled)}
  };
 }
 if(actions.children.length)$('#modalFields').append(actions);
 const hint=document.createElement('p');hint.className='muted';hint.textContent=values.id?'Saving replaces this draft only. Recipient information stays as shown; verify permission before using the message.':'Saving creates a new draft. Nothing is sent.';$('#modalFields').append(hint);
}

const fields = {
  contact: `<div class="form-grid"><div class="field"><label>First name *</label><input name="first_name" required></div><div class="field"><label>Last name</label><input name="last_name"></div><div class="field"><label>Phone</label><input name="phone"></div><div class="field"><label>Email</label><input name="email" type="email"></div><div class="field full"><label>Street address</label><input name="street_address" autocomplete="street-address"></div><div class="field full"><label>Apartment, suite, or unit</label><input name="address_line_2"></div><div class="field"><label>City</label><input name="city" autocomplete="address-level2"></div><div class="field"><label>State</label><input name="state" autocomplete="address-level1"></div><div class="field"><label>ZIP code</label><input name="postal_code" inputmode="numeric" autocomplete="postal-code"></div><div class="field"><label>Relationship</label><select name="type"><option>Prospect</option><option>Buyer</option><option>Seller</option><option>Past Client</option><option>Referral Partner</option><option>Vendor</option></select></div><div class="field"><label>Stage</label><select name="stage"><option>New</option><option>Nurturing</option><option>Active</option><option>Under Contract</option><option>Closed</option><option>Inactive</option></select></div><div class="field"><label>How they found Matt</label><input name="source"></div><div class="field"><label>Next follow-up</label><input name="next_follow_up_at" type="date"></div><div class="field"><label>Birthday</label><input name="birthday" type="date"></div><div class="field"><label>Home anniversary</label><input name="anniversary" type="date"></div><div class="field full"><label>Email permission</label><select name="email_permission"><option>Not asked</option><option>Subscribed</option><option>Unsubscribed</option></select></div><div class="field full"><label>Notes</label><textarea name="notes" rows="4"></textarea></div></div>`,
  quick_lead: `<div class="form-grid"><div class="field"><label>First name *</label><input name="first_name" required placeholder="Jamie"></div><div class="field"><label>Last name</label><input name="last_name" placeholder="Carter"></div><div class="field"><label>Phone</label><input name="phone" placeholder="555-0199"></div><div class="field"><label>Email</label><input name="email" type="email" placeholder="jamie@example.com"></div><div class="field"><label>Relationship</label><select name="type"><option>Buyer</option><option>Seller</option><option>Prospect</option><option>Referral Partner</option></select></div><div class="field"><label>How they found Matt</label><input name="source" placeholder="Open house, referral, sign call"></div><div class="field full"><label>Quick note (optional)</label><textarea name="quick_note" rows="3" maxlength="5000" placeholder="Looking for 3-bedroom home near schools"></textarea></div><label class="template-confirm field full"><input type="checkbox" name="remind_tomorrow" value="1" checked> Create a follow-up reminder due tomorrow</label></div>`,
  deal: `<div class="form-grid"><div class="field full"><label>Deal title *</label><input name="title" required maxlength="200" placeholder="412 Maple Ridge — Buyer"></div><div class="field"><label>Client / Contact</label><select name="contact_id"><option value="">No linked contact</option></select></div><div class="field"><label>Side</label><select name="side"><option>Buyer</option><option>Seller</option><option>Dual</option><option>Lease</option></select></div><div class="field"><label>Pipeline stage</label><select name="stage"><option>New Lead</option><option>Touring / Active</option><option>Under Contract</option><option>Closing</option><option>Closed / Past Client</option></select></div><div class="field"><label>Target area / neighborhood</label><input name="target_area" maxlength="150" placeholder="Oakwood, Northside"></div><div class="field full"><label>Property address</label><input name="property_address" maxlength="250" placeholder="412 Maple Ridge Rd"></div><div class="field"><label>Price / Budget ($)</label><input name="price" type="number" min="0" max="100000000" step="1000" placeholder="450000"></div><div class="field"><label>Est. commission (%)</label><input name="commission_rate" type="number" min="0" max="25" step="0.1" value="3"></div><div class="field"><label>Inspection date</label><input name="inspection_date" type="date"></div><div class="field"><label>Appraisal date</label><input name="appraisal_date" type="date"></div><div class="field full"><label>Target closing date</label><input name="closing_date" type="date"></div><div class="field full"><label>Transaction notes</label><textarea name="notes" rows="3" maxlength="5000" placeholder="Lender, contingencies, repair items…"></textarea></div></div>`,
  task: `<div class="form-grid"><div class="field full"><label>What needs doing? *</label><input name="title" required></div><div class="field"><label>Due date</label><input name="due_at" type="date"></div><div class="field"><label>Priority</label><select name="priority"><option>Normal</option><option>High</option><option>Low</option></select></div><div class="field full"><label>Contact (optional)</label><select name="contact_id"><option value="">No contact</option></select></div></div>`,
  campaign: `<div class="form-grid"><div class="field full"><label>Draft name *</label><input name="name" required maxlength="200" placeholder="October homeowner update"></div><div class="field"><label>Channel</label><select name="channel"><option>Email</option><option>Postal mail</option><option>Phone list</option><option>Social draft</option></select></div><div class="field"><label>Audience</label><select name="audience"><option>All opted-in contacts</option><option>Active buyers</option><option>Active sellers</option><option>Past clients</option><option>Referral partners</option></select></div><div class="field full"><label>Subject or title</label><input name="subject" maxlength="300"></div><div class="field full"><label>Draft message</label><textarea name="body" rows="7" maxlength="20000"></textarea></div></div>`,
  import: `<div class="import-help"><strong>Use the file you already have.</strong><br>Choose an iPhone vCard (.vcf) or a CSV from Excel, Outlook, Google, or another contact app.</div><div class="field"><label>Contact file</label><input id="contactFile" name="contact_file" type="file" accept=".csv,.vcf,text/csv,text/vcard" required></div><div id="importPreview" class="import-preview">No file selected.</div><p class="muted">Only identical active records are skipped. People sharing an email or phone are kept. Reimporting changed records may add another entry. Imported contacts start as “New,” with email permission set to “Not asked.”</p>`
};
function openModal(kind,title,values={}){
  $('#deleteContact').hidden=true;
  $('#modalTitle').textContent=title;
  $('#modalFields').innerHTML=fields[kind];
  $('#modalForm').dataset.kind=kind;
  $('#modalForm').dataset.id=values.id||'';
  $('#modalForm').dataset.aiReview='';
  $('#modalForm').dataset.updatedAt=kind==='campaign'&&values.id?values.updated_at||'':'';
  for(const [k,v] of Object.entries(values)){
    const el=$(`#modalForm [name="${k}"]`);
    if(el){
      if(el.tagName==='SELECT'&&v&&!Array.from(el.options).some(o=>o.value===v))el.add(new Option(v,v));
      el.value=['next_follow_up_at','birthday','anniversary','inspection_date','appraisal_date','closing_date'].includes(k)&&v?String(v).slice(0,10):(v??'');
    }
  }
  if(kind==='task'||kind==='deal'){
    if(kind==='task') setupQuickDates();
    const select=$('#modalForm [name="contact_id"]');
    const populateSelect = cs => {
      if(!select.isConnected)return;
      select.innerHTML=`<option value="">${kind==='deal'?'No linked contact':'No contact'}</option>`+cs.map(c=>`<option value="${c.id}">${esc(c.first_name)} ${esc(c.last_name)}</option>`).join('');
      select.value=values.contact_id||'';
    };
    if (state.todayReady && state.todayContacts.length) {
      populateSelect([...state.todayContacts].sort((a,b)=>`${a.first_name} ${a.last_name}`.localeCompare(`${b.first_name} ${b.last_name}`)));
    } else {
      api('/api/contacts?sort=name').then(populateSelect).catch(err=>notify(err.message,true));
    }
    if(kind==='deal' && values.id){
      const delBtn=$('#deleteContact');
      delBtn.hidden=false;
      delBtn.textContent='Archive deal';
      delBtn.onclick=async()=>{
        if(delBtn.disabled)return;
        delBtn.disabled=true;
        try{
          await api(`/api/deals/${values.id}`,{method:'PATCH',body:JSON.stringify({archived:1})});
          $('#modal').close();
          notify('Deal archived');
          await loadSummary();
        }catch(err){notify(err.message,true)}finally{delBtn.disabled=false}
      };
    }
  }
  if(kind==='import'){
    $('#saveModal').textContent='Import contacts';
    state.importRows=[];
    $('#contactFile').onchange=readContactFile;
  }else if(kind==='quick_lead'){
    $('#saveModal').textContent='Save quick lead';
  }else if(kind==='deal'){
    $('#saveModal').textContent=values.id?'Save deal':'Create deal';
  }else{
    $('#saveModal').textContent='Save';
  }
  $('#modal').showModal();
}
function setupQuickDates(){
 const input=$('#modalForm [name="due_at"]');input.value=deskDay();input.required=true;
 const buttons=document.createElement('div');buttons.className='item-actions';buttons.innerHTML='<button type="button" class="ghost chip-btn" data-date-offset="0">Today</button><button type="button" class="ghost chip-btn" data-date-offset="1">+1d</button><button type="button" class="ghost chip-btn" data-date-offset="3">+3d</button><button type="button" class="ghost chip-btn" data-date-offset="7">+7d</button><button type="button" class="ghost chip-btn" data-date-offset="30">+30d</button><button type="button" class="ghost chip-btn" id="chooseReminderDate">Custom</button>';input.parentElement.append(buttons);
 $$('[data-date-offset]').forEach(b=>b.onclick=()=>input.value=CrmToday.addDays(deskDay(),Number(b.dataset.dateOffset)));$('#chooseReminderDate').onclick=()=>{input.focus();input.showPicker?.()};
}
function openContact(c){
 openModal('contact',`${c.first_name} ${c.last_name||''}`,c);
 const button=$('#deleteContact');button.hidden=false;button.textContent=c.archived?'Restore contact':'Delete contact';button.onclick=()=>changeContactArchive(c,button);
 const actions=document.createElement('section');actions.className='contact-actions';actions.innerHTML=`<h3>Contact actions</h3><div class="item-actions"><button type="button" class="primary chip-btn" id="contactAddNote">Log note / call</button><button type="button" class="ghost chip-btn" id="contactFollowup">Schedule follow-up</button><button type="button" class="ghost chip-btn" id="contactHistory">View history</button>${runtime?.hosted&&runtime.assistant?'<button type="button" class="ghost chip-btn" id="contactDraft">Help me draft</button>':''}</div><div class="item-actions" id="contactShortcuts"></div><div id="contactActionBody" aria-live="polite"></div>`;
 $('#modalFields').prepend(actions);
 const shortcuts=$('#contactShortcuts');
 const dial=cleanDial(c.phone);
 for(const [value,prefix,label] of [[dial,'tel:','Call'],[dial,'sms:','Text'],[c.email,'mailto:','Email']]){
   if(value){const link=document.createElement('a');link.className='button ghost chip-btn';link.href=prefix+encodeURIComponent(value);link.textContent=label;shortcuts.append(link)}
 }
 $('#modalForm').dataset.savedFields=JSON.stringify(Object.fromEntries(new FormData($('#modalForm')).entries()));
 if(c.next_follow_up_at&&!c.archived){const complete=document.createElement('button');complete.type='button';complete.className='ghost chip-btn';complete.textContent='Mark follow-up complete';complete.dataset.completeContact=c.id;actions.querySelector('.item-actions').append(complete);bindDeskActions()}
 $('#contactAddNote').onclick=()=>showContactNote(c);
 $('#contactFollowup').disabled=!!c.archived;$('#contactFollowup').onclick=()=>leaveContactFor(()=>openModal('task',`Follow up with ${c.first_name}`,{contact_id:c.id}));
 $('#contactHistory').onclick=()=>showContactHistory(c);
 if($('#contactDraft')){$('#contactDraft').disabled=!!c.archived;$('#contactDraft').onclick=()=>leaveContactFor(()=>{$('#modal').close();draftFollowup(c.id)})}
}
async function showContactHistory(c){
 const body=$('#contactActionBody');body.textContent='Loading history…';try{const history=await api(`/api/contacts/${c.id}/activity`);if(!body.isConnected)return;body.innerHTML=`<h3>Saved contact history</h3>${c.notes?`<p><strong>Contact notes</strong><br>${esc(c.notes).replace(/\n/g,'<br>')}</p>`:''}`+history.map(a=>`<article><strong>${esc(a.kind)} · ${date(a.occurred_at)}</strong><p>${esc(a.summary).replace(/\n/g,'<br>')}</p></article>`).join('')+(history.length||c.notes?'':'<p>No notes or activity saved yet.</p>');const tasks=visibleTasks().filter(t=>Number(t.contact_id)===Number(c.id));body.innerHTML+='<h3>Open reminders</h3>'+taskHtml(tasks);bindDeskActions()}catch(error){if(body.isConnected)body.textContent='History could not load. Try View history again.'}
}
function showContactNote(c){
 const body=$('#contactActionBody');
 body.innerHTML='<div class="note-composer"><div class="field"><label for="newContactKind">Touchpoint type</label><select id="newContactKind"><option>Note</option><option>Call</option><option>Text</option><option>Email</option><option>Showing</option><option>Meeting</option></select></div><div class="field"><label for="newContactNote">What would you like to remember?</label><textarea id="newContactNote" rows="3" maxlength="5000"></textarea></div><button type="button" class="primary chip-btn" id="saveContactNote">Save note</button></div>';
 $('#newContactNote').focus();
 $('#saveContactNote').onclick=e=>saveContactNote(c,e.target,$('#newContactNote'),$('#newContactKind').value);
}
async function saveContactNote(c,button,input,kind='Note'){
 const summary=input.value.trim();if(!summary){input.focus();return}if(button.disabled)return;button.disabled=true;
 try{await api(`/api/contacts/${c.id}/activity`,{method:'POST',body:JSON.stringify({kind:kind||'Note',summary})})}catch(error){notify(error.message,true);button.disabled=false;return}
 input.value='';notify(kind==='Note'?'Note saved':`${kind} logged`);await showContactHistory(c);
 try{await loadSummary()}catch{notify('Note saved. The daily lists could not refresh; reload to retry.',true)}
}
async function leaveContactFor(action){
 const form=$('#modalForm'),current=JSON.stringify(Object.fromEntries(new FormData(form).entries()));
 if(current!==form.dataset.savedFields||$('#newContactNote')?.value?.trim()){
  const dialog=$('#unsavedConfirm');const leave=await new Promise(resolve=>{const finish=value=>{dialog.oncancel=null;dialog.close();resolve(value)};$('#keepEditingContact').onclick=()=>finish(false);$('#leaveContact').onclick=()=>finish(true);dialog.oncancel=e=>{e.preventDefault();finish(false)};dialog.showModal();$('#keepEditingContact').focus()});
  if(!leave)return;
 }
 action();
}
function confirmContactDeletion(contact){
  const dialog=$('#deleteConfirm');
  $('#deleteConfirmText').textContent=`Remove ${contact.first_name} ${contact.last_name||''} from current contacts? You can restore them from Deleted contacts. Notes and reminders are kept.`;
  return new Promise(resolve=>{
    const finish=value=>{dialog.oncancel=null;dialog.close();resolve(value)};
    $('#keepContact').onclick=()=>finish(false);
    $('#confirmDeleteContact').onclick=()=>finish(true);
    dialog.oncancel=e=>{e.preventDefault();finish(false)};
    dialog.showModal();$('#keepContact').focus();
  });
}
async function changeContactArchive(contact,button){
  const archived=contact.archived?0:1;
  if(button.disabled)return;
  button.disabled=true;
  if(archived&&!await confirmContactDeletion(contact)){button.disabled=false;return;}
  button.disabled=true;
  try{
    await api(`/api/contacts/${contact.id}`,{method:'PATCH',body:JSON.stringify({archived})});
    if($('#modal').open)$('#modal').close();
    notify(archived?'Contact moved to Deleted contacts':'Contact restored');
    await Promise.all([loadSummary(),loadContacts()]);
  }catch(error){notify(error.message,true)}finally{button.disabled=false}
}
async function saveModal(e){
 e.preventDefault();const button=$('#saveModal');if(button.disabled)return;
 const data=Object.fromEntries(new FormData(e.target).entries()),kind=e.target.dataset.kind,id=e.target.dataset.id;
 if(kind==='campaign'&&id&&e.target.dataset.updatedAt)data.expected_updated_at=e.target.dataset.updatedAt;
 const aiReview=e.target.dataset.aiReview==='1';
 const controls=$$('#modalForm input,#modalForm select,#modalForm textarea,#modalForm button').map(control=>[control,control.disabled]);button.disabled=true;controls.forEach(([control])=>control.disabled=true);
 const modal=$('#modal');modal.oncancel=event=>event.preventDefault();
 let result,savedCampaign,quickLeadNote='';
 try{
  if(kind==='contact')await api(id?`/api/contacts/${id}`:'/api/contacts',{method:id?'PATCH':'POST',body:JSON.stringify(data)});
  if(kind==='deal'){
    const payload={...data,price:data.price===''?0:Number(data.price),commission_rate:data.commission_rate===''?3:Number(data.commission_rate)};
    await api(id?`/api/deals/${id}`:'/api/deals',{method:id?'PATCH':'POST',body:JSON.stringify(payload)});
  }
  if(kind==='quick_lead'){
    const remind=data.remind_tomorrow==='1';
    const note=String(data.quick_note||'').trim();
    const created=await api('/api/contacts',{method:'POST',body:JSON.stringify({first_name:data.first_name,last_name:data.last_name||'',phone:data.phone||'',email:data.email||'',type:data.type||'Buyer',stage:'New',source:data.source||''})});
    if(note)await api(`/api/contacts/${created.id}/activity`,{method:'POST',body:JSON.stringify({kind:'Note',summary:note})});
    if(remind)await api('/api/tasks',{method:'POST',body:JSON.stringify({contact_id:created.id,title:`Follow up with ${created.first_name}`,due_at:CrmToday.addDays(deskDay(),1),priority:'Normal'})});
    quickLeadNote=remind?'Lead saved + reminder set for tomorrow':'Lead saved';
  }
  if(kind==='task')await api('/api/tasks',{method:'POST',body:JSON.stringify(data)});
  if(kind==='campaign')savedCampaign=await api(id?`/api/campaigns/${id}`:'/api/campaigns',{method:id?'PATCH':'POST',body:JSON.stringify(data)});
  if(kind==='import'){if(!state.importRows.length)throw new Error('Choose a contact file first');result=await api('/api/import/contacts',{method:'POST',body:JSON.stringify({contacts:state.importRows})})}
 }catch(error){notify(error.message,true);return}
 finally{modal.oncancel=null;controls.forEach(([control,disabled])=>control.disabled=disabled);button.disabled=false}
 notify(result?`${result.imported} imported · ${result.duplicates_skipped} duplicates skipped`:(quickLeadNote||'Saved'));modal.close();
 try{
  if(aiReview&&savedCampaign&&typeof onCampaignSaved==='function')onCampaignSaved(savedCampaign);
  await loadSummary();
  if($('#contactStatus')?.value==='1') await loadContacts();
  if(state.currentView==='campaigns') renderCampaignsList();
 }catch{notify('Saved. Some lists could not refresh; reload to retry.',true)}
}
function parseCSV(text){
  const lines=[];let row=[],field='',quoted=false;
  for(let i=0;i<text.length;i++){const c=text[i];if(c==='"'){if(quoted&&text[i+1]==='"'){field+='"';i++}else quoted=!quoted}else if(c===','&&!quoted){row.push(field);field=''}else if((c==='\n'||c==='\r')&&!quoted){if(c==='\r'&&text[i+1]==='\n')i++;row.push(field);if(row.some(x=>x.trim()))lines.push(row);row=[];field=''}else field+=c}row.push(field);if(row.some(x=>x.trim()))lines.push(row);if(lines.length<2)return[];
  const headers=lines[0].map(h=>h.trim().toLowerCase().replace(/^\ufeff/,''));
  const pick=(obj,names)=>{for(const n of names){const i=headers.indexOf(n);if(i>=0&&obj[i]?.trim())return obj[i].trim()}return''};
  return lines.slice(1).map(r=>{let first=pick(r,['first name','given name','firstname','first']);let last=pick(r,['last name','family name','surname','lastname','last']);const full=pick(r,['name','full name','display name']);if(!first&&full){const parts=full.trim().split(/\s+/);first=parts.shift()||'';last=parts.join(' ')}return{first_name:first,last_name:last,email:pick(r,['email','e-mail address','email address','e-mail 1 - value','email 1 - value']),phone:pick(r,['phone','mobile phone','phone number','phone 1 - value','primary phone','business phone']),street_address:pick(r,['street address','address','address 1','address line 1','street','home address']),address_line_2:pick(r,['address 2','address line 2','apartment','apt','suite','unit']),city:pick(r,['city','home city']),state:pick(r,['state','province','region','home state']),postal_code:pick(r,['zip','zip code','zipcode','postal code','postcode']),type:pick(r,['type','relationship','contact type']),source:pick(r,['source','lead source']),notes:pick(r,['notes','note','comments'])}}).filter(c=>c.first_name);
}
function vcardValue(block,key){const line=block.split('\n').find(l=>l.split(':')[0].toUpperCase().split(';')[0]===key);return line?line.slice(line.indexOf(':')+1).replace(/\\n/gi,'\n').replace(/\\([,;\\])/g,'$1').trim():''}
function parseVCard(text){const unfolded=text.replace(/\r\n[ \t]/g,'').replace(/\r/g,'\n');return unfolded.split(/BEGIN:VCARD/i).slice(1).map(block=>{const n=vcardValue(block,'N').split(';');const full=vcardValue(block,'FN');let first=n[1]||'',last=n[0]||'';if(!first&&full){const p=full.split(/\s+/);first=p.shift()||'';last=p.join(' ')}const org=vcardValue(block,'ORG');const adr=vcardValue(block,'ADR').split(';');return{first_name:first,last_name:last,email:vcardValue(block,'EMAIL'),phone:vcardValue(block,'TEL'),street_address:adr[2]||'',address_line_2:adr[1]||'',city:adr[3]||'',state:adr[4]||'',postal_code:adr[5]||'',notes:[vcardValue(block,'NOTE'),org?`Organization: ${org}`:''].filter(Boolean).join('\n'),source:'iPhone / vCard'}}).filter(c=>c.first_name)}
async function readContactFile(e){const file=e.target.files[0];if(!file)return;const text=await file.text();state.importRows=file.name.toLowerCase().endsWith('.vcf')||/BEGIN:VCARD/i.test(text)?parseVCard(text):parseCSV(text);$('#importPreview').innerHTML=state.importRows.length?`<strong>${state.importRows.length} contacts ready</strong><br>${esc(state.importRows.slice(0,3).map(c=>`${c.first_name} ${c.last_name}`.trim()).join(', '))}${state.importRows.length>3?'…':''}`:'No usable contacts found. Make sure the first CSV row contains column names.'}

$('#dateLabel').textContent=new Date().toLocaleDateString([], {weekday:'long',month:'long',day:'numeric'});
$$('.nav[data-view]').forEach(b=>b.onclick=()=>go(b.dataset.view));$$('[data-go]').forEach(b=>b.onclick=()=>go(b.dataset.go));
$('#addContactTop').onclick=$('#quickContact').onclick=()=>openModal('contact','Add contact');
$('#quickLeadTop').onclick=$('#quickLeadToday').onclick=()=>openModal('quick_lead','Quick lead capture');
$('#quickTask').onclick=$('#addTask').onclick=()=>openModal('task','Add reminder');$('#addCampaign').onclick=()=>openModal('campaign','New campaign draft');
$('#importContacts').onclick=()=>openModal('import','Import contacts');
$('#closeModal').onclick=$('#cancelModal').onclick=()=>$('#modal').close();$('#modalForm').onsubmit=saveModal;

// Fast search + event delegation
let searchTimer=null;
$('#contactSearch').oninput=()=>{
  if($('#contactStatus').value==='0' && state.todayReady && globalThis.Desk10x?.renderContactsFast){
    globalThis.Desk10x.renderContactsFast();
    return;
  }
  clearTimeout(searchTimer);searchTimer=setTimeout(()=>loadContacts().catch(e=>notify(e.message,true)),150);
};
for(const id of ['stageFilter','typeFilter','ageFilter','sortFilter']){
  const el=$('#'+id);
  if(el)el.onchange=()=>loadContacts().catch(e=>notify(e.message,true));
}
$('#clearContactFilters').onclick=()=>{
  $('#contactSearch').value='';
  $('#stageFilter').value='';
  $('#typeFilter').value='';
  $('#ageFilter').value='';
  $('#contactStatus').value='0';
  $('#sortFilter').value='updated';
  state.activeSegment='all';
  $$('[data-segment]').forEach(b=>b.classList.toggle('active',b.dataset.segment==='all'));
  loadContacts().catch(e=>notify(e.message,true));
};
$('#contactsShowMore').onclick=()=>{state.contactsLimit+=50;renderContactsTable()};
$('#contactsShowAll').onclick=()=>{state.contactsLimit=state.contacts.length;renderContactsTable()};
$('#contactRows').onclick=e=>{
  if(e.target.closest('a')) return;
  const outreachBtn=e.target.closest('[data-outreach-id]');
  if(outreachBtn){e.stopPropagation();const c=contactById(outreachBtn.dataset.outreachId);if(c)globalThis.Desk10x?.openQuickOutreach(c);return}
  const editBtn=e.target.closest('[data-edit]');
  if(editBtn){e.stopPropagation();const c=contactById(editBtn.dataset.edit);if(c)openContact(c);return}
  const archBtn=e.target.closest('[data-archive]');
  if(archBtn){e.stopPropagation();const c=contactById(archBtn.dataset.archive)||state.contacts.find(x=>x.id===+archBtn.dataset.archive);if(c)changeContactArchive(c,archBtn);return}
  const tr=e.target.closest('tr[data-id]');
  if(tr){const c=contactById(tr.dataset.id)||state.contacts.find(x=>x.id===+tr.dataset.id);if(c){if(globalThis.Desk10x?.openContactDrawer)globalThis.Desk10x.openContactDrawer(c);else openContact(c)}}
};

// Interactive Today KPI cards
function handleStatJump(target){
  if(target==='contacts'){
    $('#stageFilter').value='';$('#contactStatus').value='0';state.activeSegment='all';go('contacts');
  }else if(target==='active'){
    $('#stageFilter').value='Active';$('#contactStatus').value='0';state.activeSegment='all';go('contacts');
  }else if(target==='pipeline'){
    go('pipeline');
  }else if(target==='due'){
    $('#todayTasksPanel')?.scrollIntoView({behavior:'smooth',block:'start'});
  }else if(target==='overdue'){
    $('#overdueTasksPanel')?.scrollIntoView({behavior:'smooth',block:'start'});
  }
}
$$('[data-stat-jump]').forEach(card=>{
  card.onclick=()=>handleStatJump(card.dataset.statJump);
  card.onkeydown=e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();handleStatJump(card.dataset.statJump)}};
});

// Calendar feed controls (Help view)
async function loadFeedUrl(rotate=false){
  try{
    const data=await api('/api/calendar/token',{method:'POST',body:JSON.stringify(rotate?{rotate:true}:{})});
    const url=`${location.origin}/api/calendar.ics?token=${data.token}`;
    $('#feedUrl').textContent=url;
    $('#feedUrlWrap').hidden=false;
    $('#copyFeedUrl').hidden=false;
    notify(rotate?'New calendar feed link created. Previous link revoked.':'Private calendar feed link ready.');
  }catch(err){notify(err.message,true)}
}
$('#showFeedUrl').onclick=()=>loadFeedUrl(false);
$('#rotateFeedToken').onclick=()=>{if(confirm('Create a new private calendar link? Any calendar app using the old link will stop updating until updated.'))loadFeedUrl(true)};
$('#copyFeedUrl').onclick=async()=>{
  const url=$('#feedUrl').textContent;if(!url)return;
  try{await navigator.clipboard.writeText(url);notify('Calendar link copied')}catch{notify('Copy unavailable. Select the link text manually.',true)}
};
$('#downloadIcs').onclick=async()=>{
  try{
    await runtimeReady;
    const res=await fetch('/api/calendar.ics',{credentials:'same-origin'});
    if(!res.ok)throw new Error('Could not download calendar file.');
    const blob=await res.blob();
    const url=URL.createObjectURL(blob);
    const link=document.createElement('a');
    link.href=url;link.download='matt-realty-desk.ics';
    document.body.append(link);link.click();link.remove();
    setTimeout(()=>URL.revokeObjectURL(url),1000);
    notify('Calendar file downloaded.');
  }catch(err){notify(err.message,true)}
};

$('#backupNow').onclick=async()=>{try{const snapshot=await api('/api/backup',{method:'POST',body:'{}'});if(runtime.hosted){const url=URL.createObjectURL(new Blob([JSON.stringify(snapshot,null,2)],{type:'application/json'}));const link=document.createElement('a');link.href=url;link.download='realty-desk-snapshot-'+new Date().toISOString().slice(0,10)+'.json';document.body.append(link);link.click();link.remove();setTimeout(()=>URL.revokeObjectURL(url),1000);notify('Full snapshot downloaded. Keep a private copy.')}else notify('Backup created')}catch(e){notify(e.message,true)}};
function confidenceText(value){return typeof value==='number'?`Needle confidence: ${Math.round(value*100)}%`:''}
const assistantModes={general:{name:'General Assistant',note:'Talk through ideas and plans with the stronger local discussion model.',placeholder:'Ask a question or talk through an idea.'},coach:{name:'Follow-up Coach',note:'Prepare a call, work through an objection, or choose a respectful next step.',placeholder:'Example: How should I follow up with a buyer who has gone quiet?'},marketing:{name:'Marketing Writer',note:'Create warm, credible copy that stays as a draft until you review it.',placeholder:'Example: Draft a friendly open-house follow-up text.'},crm:{name:'CRM Actions',note:'Find contacts or prepare contacts and reminders. Changes always require confirmation.',placeholder:'Example: Remind me Friday to call Susan Miller.'}};
let assistantMode=localStorage.getItem('matt-realty-assistant-mode')||'general';if(!assistantModes[assistantMode])assistantMode='general';
const assistantHistory={general:[],coach:[],marketing:[]};
let replyAudio=null,replyAudioUrl='';
const speakReplies=$('#speakReplies');speakReplies.checked=localStorage.getItem('matt-realty-speak-replies')!=='false';speakReplies.onchange=()=>{localStorage.setItem('matt-realty-speak-replies',String(speakReplies.checked));if(!speakReplies.checked&&replyAudio)replyAudio.pause()};
async function speakAnswer(text){await runtimeReady;if(!runtime.voice)return;if(!speakReplies.checked||!text)return;try{if(replyAudio)replyAudio.pause();if(replyAudioUrl)URL.revokeObjectURL(replyAudioUrl);const response=await fetch('/api/tts',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({text})});if(!response.ok){const data=await response.json().catch(()=>({}));throw new Error(data.error||'Spoken replies are unavailable')}replyAudioUrl=URL.createObjectURL(await response.blob());replyAudio=new Audio(replyAudioUrl);await replyAudio.play()}catch(err){speakReplies.checked=false;localStorage.setItem('matt-realty-speak-replies','false');notify(err.message,true)}}
function renderDiscussion(mode){const history=assistantHistory[mode]||[];$('#assistantAnswer').innerHTML=history.length?history.map(item=>`<div class="chat-turn ${item.role}"><strong>${item.role==='user'?'You':esc(assistantModes[mode].name)}</strong>${esc(item.content).replace(/\n/g,'<br>')}</div>`).join(''):'Start a new local conversation by speaking or typing.'}
function selectAssistantMode(mode){if(!assistantModes[mode])return;assistantMode=mode;localStorage.setItem('matt-realty-assistant-mode',mode);const config=assistantModes[mode];$$('[data-assistant-mode]').forEach(button=>{const selected=button.dataset.assistantMode===mode;button.classList.toggle('selected',selected);button.setAttribute('aria-checked',String(selected))});$('#assistantModeNote').textContent=config.note;$('#assistantPrompt').placeholder=config.placeholder;$('#assistantSubmit').textContent=mode==='crm'?'Understand CRM request':`Ask ${config.name}`;if(mode==='crm')$('#assistantAnswer').textContent='CRM changes appear here for confirmation before anything is saved.';else renderDiscussion(mode);voiceUi('idle',`Ready for ${config.name}. Hold to talk, or tap once to start.`)}
async function confirmCommand(token,button){button.disabled=true;button.textContent='Working…';try{const result=await api('/api/command/execute',{method:'POST',body:JSON.stringify({token})});$('#assistantAnswer').innerHTML=`<div class="command-card"><strong>${esc(result.message)}</strong><span class="muted">Completed after your confirmation.</span></div>`;notify(result.message);await loadSummary()}catch(err){button.disabled=false;button.textContent='Confirm and do it';notify(err.message,true)}}
function renderCommand(result){const confidence=confidenceText(result.confidence);if(result.kind==='confirmation'){const box=$('#assistantAnswer');box.innerHTML=`<div class="command-card"><strong>${esc(result.preview)}</strong><span class="muted">Review this carefully. Nothing has changed yet.</span><br><button class="primary" id="confirmCommand" type="button">Confirm and do it</button>${confidence?`<div class="confidence">${esc(confidence)}</div>`:''}</div>`;$('#confirmCommand').onclick=e=>confirmCommand(result.token,e.currentTarget);return}if(result.kind==='search'){const items=result.results.map(c=>`<div class="command-contact"><strong>${esc(c.first_name)} ${esc(c.last_name)}</strong><span class="muted">${esc(c.type)} · ${esc(c.stage)}${c.phone?' · '+esc(c.phone):''}${c.email?' · '+esc(c.email):''}${address(c)?' · '+esc(address(c)):''}</span></div>`).join('');$('#assistantAnswer').innerHTML=`<div class="command-card"><strong>${result.results.length} contact${result.results.length===1?'':'s'} found</strong>${items||'<span class="muted">No matching contacts.</span>'}${confidence?`<div class="confidence">${esc(confidence)}</div>`:''}</div>`;return}if(result.kind==='answer'){$('#assistantAnswer').textContent=result.answer;return}$('#assistantAnswer').textContent=result.message||'I could not match that request to a safe action.'}
async function runAssistant(prompt){await runtimeReady;if(!runtime.assistant)return;prompt=String(prompt||'').trim();if(!prompt)return;$('#assistantPrompt').value=prompt;const mode=assistantMode,config=assistantModes[mode],history=mode==='crm'?[]:[...(assistantHistory[mode]||[])];$('#assistantAnswer').textContent=mode==='crm'?'Needle is understanding the CRM request…':`${config.name} is thinking locally…`;try{const result=await api('/api/command/interpret',{method:'POST',body:JSON.stringify({prompt,mode,history})});if(mode!=='crm'&&result.kind==='answer'){assistantHistory[mode].push({role:'user',content:prompt},{role:'assistant',content:result.answer});assistantHistory[mode]=assistantHistory[mode].slice(-12);renderDiscussion(mode)}else renderCommand(result);const spoken=result.kind==='answer'?result.answer:result.kind==='confirmation'?`${result.preview}. Please review and confirm.`:result.kind==='search'?`I found ${result.results.length} matching contacts.`:result.message;await speakAnswer(spoken)}catch(err){$('#assistantAnswer').textContent=err.message;throw err}}
$('#assistantForm').onsubmit=async e=>{e.preventDefault();try{await runAssistant($('#assistantPrompt').value)}catch{}};
let voiceRecorder=null,voiceStream=null,voiceChunks=[],voiceTimer=null,voiceBusy=false;
function voiceUi(mode,message){const button=$('#voiceCommand');button.classList.toggle('recording',mode==='recording');button.disabled=mode==='processing';button.setAttribute('aria-pressed',String(mode==='recording'));button.textContent=mode==='recording'?'Stop and send':mode==='processing'?'Transcribing…':`Speak to ${assistantModes[assistantMode].name}`;$('#voiceStatus').textContent=message}
function stopVoiceTracks(){clearTimeout(voiceTimer);voiceTimer=null;if(voiceStream){voiceStream.getTracks().forEach(track=>track.stop());voiceStream=null}}
async function finishVoice(){if(!voiceChunks.length){voiceBusy=false;stopVoiceTracks();voiceUi('idle','No recording was captured. Please try again.');return}voiceUi('processing','Step 1 of 2: transcribing your recording locally…');const blob=new Blob(voiceChunks,{type:voiceRecorder?.mimeType||'audio/webm'});voiceChunks=[];stopVoiceTracks();try{const res=await fetch('/api/voice/transcribe',{method:'POST',headers:{'Content-Type':blob.type||'audio/webm'},body:blob});const data=await res.json();if(!res.ok)throw new Error(data.error||'Voice transcription failed');$('#assistantPrompt').value=data.transcript;voiceUi('processing',`Step 2 of 2: understood “${data.transcript}” in ${data.transcription_seconds}s. Preparing the result…`);await runAssistant(data.transcript);voiceUi('idle',`Completed. Voice recognition took ${data.transcription_seconds}s.`)}catch(err){voiceUi('idle',err.message);notify(err.message,true)}finally{voiceBusy=false}}
async function toggleVoice(){await runtimeReady;if(!runtime.voice)return;if(voiceBusy)return;if(voiceRecorder?.state==='recording'){voiceRecorder.stop();return}if(!navigator.mediaDevices?.getUserMedia||!window.MediaRecorder){voiceUi('idle','This browser cannot record audio. Use typed requests or Super+H dictation.');return}try{voiceStream=await navigator.mediaDevices.getUserMedia({audio:{channelCount:1,echoCancellation:true,noiseSuppression:true,autoGainControl:true}});const preferred=['audio/webm;codecs=opus','audio/webm','audio/ogg;codecs=opus'].find(type=>MediaRecorder.isTypeSupported(type));voiceChunks=[];voiceRecorder=new MediaRecorder(voiceStream,preferred?{mimeType:preferred}:undefined);voiceRecorder.ondataavailable=e=>{if(e.data.size)voiceChunks.push(e.data)};voiceRecorder.onstop=()=>{voiceBusy=true;finishVoice()};voiceRecorder.onerror=()=>{voiceBusy=false;stopVoiceTracks();voiceUi('idle','The microphone recording failed. Please try again.')};voiceRecorder.start();voiceUi('recording','Listening… speak your request, then press Stop and send.');voiceTimer=setTimeout(()=>{if(voiceRecorder?.state==='recording')voiceRecorder.stop()},45000)}catch(err){stopVoiceTracks();voiceUi('idle',err.name==='NotAllowedError'?'Microphone permission was denied. Allow it for Realty Desk and try again.':'Could not open the microphone.');notify('Could not open the microphone',true)}}
let voicePressStarted=0;
const voiceButton=$('#voiceCommand');
$$('[data-assistant-mode]').forEach(button=>button.onclick=()=>selectAssistantMode(button.dataset.assistantMode));selectAssistantMode(assistantMode);
$('#newAssistantConversation').onclick=()=>{if(assistantMode!=='crm')assistantHistory[assistantMode]=[];$('#assistantPrompt').value='';selectAssistantMode(assistantMode)};
voiceButton.onpointerdown=e=>{if(e.pointerType==='mouse'&&e.button!==0)return;voicePressStarted=performance.now();voiceButton.setPointerCapture?.(e.pointerId);toggleVoice()};
voiceButton.onpointerup=()=>{const held=performance.now()-voicePressStarted;voicePressStarted=0;if(held>=450&&voiceRecorder?.state==='recording')voiceRecorder.stop()};
voiceButton.onpointercancel=()=>{voicePressStarted=0;if(voiceRecorder?.state==='recording')voiceRecorder.stop()};
voiceButton.onclick=e=>{if(e.detail===0)toggleVoice()};
$$('[data-command-example]').forEach(button=>button.onclick=()=>{$('#assistantPrompt').value=button.dataset.commandExample;$('#assistantPrompt').focus()});
$$('[data-theme-choice]').forEach(button=>{button.classList.toggle('selected',button.dataset.themeChoice===savedTheme);button.onclick=()=>{const theme=button.dataset.themeChoice;document.documentElement.dataset.theme=theme;localStorage.setItem('matt-realty-theme',theme);$$('[data-theme-choice]').forEach(b=>b.classList.toggle('selected',b===button));notify('Color scheme updated')}});

function registerWebMCP(){if(!runtime||runtime.hosted)return;const mc=document.modelContext;if(!mc?.registerTool)return;const tools=[{name:'list_open_followups',title:'List open follow-ups',description:'Read Matt Realty Desk open reminders.',inputSchema:{type:'object',properties:{},additionalProperties:false},annotations:{readOnlyHint:true,untrustedContentHint:true},execute:async()=>({followups:await api('/api/tasks')})},{name:'create_followup',title:'Create follow-up',description:'Create a follow-up reminder in Matt Realty Desk.',inputSchema:{type:'object',properties:{title:{type:'string'},due_at:{type:'string',description:'Date in YYYY-MM-DD format'}},required:['title'],additionalProperties:false},annotations:{readOnlyHint:false,untrustedContentHint:false},execute:async(input)=>{if(!input||typeof input.title!=='string'||!input.title.trim())throw new Error('title is required');const task=await api('/api/tasks',{method:'POST',body:JSON.stringify(input)});await loadSummary();return {id:task.id,status:'created'}}}];for(const tool of tools){try{Promise.resolve(mc.registerTool(tool)).catch(()=>{})}catch{}}}
function applyRuntime(){
if(!runtime.hosted){
 $('.system-label').textContent='LOCAL SYSTEM';$('.sidebar-foot .privacy').textContent='Private on this HP';
 $$('.hosted-only').forEach(el=>el.hidden=true);
 return;
}
$('.system-label').textContent='CLOUD CRM';$('.sidebar-foot .privacy').textContent='Private Cloudflare CRM';$('.status-chip').textContent='Ready';
$('#contactsEmpty').textContent='No contacts yet. Add your first contact.';
$('#helpStorage').innerHTML='<li>Records are stored privately in Cloudflare D1 behind Access sign-in.</li><li>Download a full JSON snapshot of contacts, reminders, activity, deals and campaign drafts anytime. D1 Time Travel provides point-in-time recovery.</li><li>Keep snapshots privately off Cloudflare. There is no automatic off-machine sync.</li><li>Email sending is off. Campaigns remain drafts until you copy or open them in your email app.</li><li>Export CSV includes contacts only, not a full backup.</li>';
$('#backupNow').textContent='Download full snapshot';$$('.local-only').forEach(el=>el.hidden=true);
$('#assistantView .eyebrow').textContent='Optional assistant';$('#assistantView h2').textContent='Assistant unavailable in this hosted setup';$('#assistantModeNote').textContent='Local AI and voice need the local computer. Contacts, deals, reminders and campaign drafts work here without them.';$('#assistantAnswer').textContent='Use Contacts to edit people, Pipeline to track deals, Follow-ups to set reminders, and Campaigns to write drafts. Nothing sends email.';$$('#assistantView button, #assistantView textarea, #assistantView input').forEach(el=>el.disabled=true);$('#voiceStatus').textContent='Local AI and voice are unavailable here.';
}
async function start(){await runtimeReady;applyRuntime();registerWebMCP();const requestedView=new URLSearchParams(location.search).get('view');if(['today','pipeline','command','contacts','followups','campaigns','assistant','help'].includes(requestedView))go(requestedView);await loadSummary();}
start().catch(e=>{$('.status-chip').textContent='Unavailable';notify(e.message,true)});

$('#contactStatus').onchange=async()=>{try{if($('#contactStatus').value==='1')populateTypeFilter(await api('/api/contacts?archived=1'));await loadContacts()}catch(e){notify(e.message,true)}};
