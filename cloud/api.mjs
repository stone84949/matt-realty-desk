import {audienceRows,parseGroupAudience} from '../static/campaign-audience.mjs';
import {calendarToken,rotateCalendarToken,handleCalendarFeed,occasionRows,hasOccasionColumns,hasDealsTable,deskToday} from './calendar.mjs';
import {AUDIENCE_COLUMNS,saveGroupDrafts,batchReceipt,AudienceError} from './group-drafts.mjs';
const IMPORT = { first_name: 100, last_name: 100, email: 250, phone: 50, street_address: 250, address_line_2: 100, city: 100, state: 50, postal_code: 30, type: 50, source: 100, notes: 5000 };
const CONTACT = { ...IMPORT, stage: 50, email_permission: 50, next_follow_up_at: 40, birthday: 10, anniversary: 10, archived: 1 };
const EXPORT_BASE = ['first_name', 'last_name', 'email', 'phone', 'street_address', 'address_line_2', 'city', 'state', 'postal_code', 'type', 'stage', 'source', 'email_permission', 'notes'];
const EXPORT_WITH_OCCASIONS = ['first_name', 'last_name', 'email', 'phone', 'street_address', 'address_line_2', 'city', 'state', 'postal_code', 'type', 'stage', 'source', 'email_permission', 'birthday', 'anniversary', 'notes'];
class InputError extends Error {
    constructor(message, status = 400) { super(message); this.status = status; }
}
const fail = (message, status) => { throw new InputError(message, status); };
const stamp = () => new Date().toISOString();
const json = (data, status = 200, headers = {}) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers } });
function object(data) { if (!data || typeof data !== 'object' || Array.isArray(data))
    fail('Expected a JSON object'); return data; }
function text(value, field, limit, required = false) { if (value === undefined || value === null)
    value = ''; if (typeof value !== 'string')
    fail(`${field} must be text`); if (value.includes('\u0000'))
    fail(field + ' contains an unsupported NUL character'); value = value.trim(); if (value.length > limit)
    fail(`${field} exceeds ${limit} characters`); if (required && !value)
    fail(`${field} is required`); return value; }
function date(value, field) { const v = text(value, field, 40); if (!v)
    return null; const m = /^(\d{4}-\d{2}-\d{2})(?:T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2}))?$/.exec(v); if (!m || !Number.isFinite(Date.parse(v)) || new Date(m[1]).toISOString().slice(0, 10) !== m[1])
    fail(`${field} must be a valid ISO date`); return v; }
function calendarDate(value, field) { const v = text(value, field, 10); if (!v)
    return ''; if (!/^\d{4}-\d{2}-\d{2}$/.test(v) || !Number.isFinite(Date.parse(v + 'T12:00:00Z')) || new Date(v + 'T12:00:00Z').toISOString().slice(0, 10) !== v)
    fail(`${field} must be a valid YYYY-MM-DD date`); return v; }
function id(value) { if (typeof value !== 'number' && typeof value !== 'string')
    fail('Invalid ID'); if (typeof value === 'string' && !/^[1-9]\d*$/.test(value))
    fail('Invalid ID'); const n = Number(value); if (!Number.isSafeInteger(n) || n <= 0)
    fail('Invalid ID'); return n; }
function fields(data, allowed) { object(data); if (Object.keys(data).some(k => !Object.hasOwn(allowed, k)))
    fail('Unsupported field'); }
function contactValues(data, partial = false) { fields(data, CONTACT); const r = {}; for (const [k, l] of Object.entries(CONTACT)) {
    if (partial && !Object.hasOwn(data, k))
        continue;
    if (k === 'archived') {
        if (data[k] === undefined) {
            if (!partial)
                r[k] = 0;
        }
        else if (data[k] === 0 || data[k] === 1 || typeof data[k] === 'boolean')
            r[k] = Number(data[k]);
        else
            fail('archived must be boolean or 0/1');
    }
    else if (k === 'next_follow_up_at')
        r[k] = date(data[k], k);
    else if (k === 'birthday' || k === 'anniversary')
        r[k] = calendarDate(data[k], k);
    else
        r[k] = text(data[k], k, l, k === 'first_name');
} if (!partial) {
    r.type ||= 'Prospect';
    r.stage ||= 'New';
    r.email_permission ||= 'Not asked';
} return r; }
const DEAL_SIDES = ['Buyer', 'Seller', 'Dual', 'Lease'];
const DEAL_STAGES = ['New Lead', 'Touring / Active', 'Under Contract', 'Closing', 'Closed / Past Client'];
const DEAL_FIELDS = { contact_id: 1, title: 200, side: 30, stage: 40, property_address: 250, target_area: 150, price: 1, commission_rate: 1, inspection_date: 10, appraisal_date: 10, closing_date: 10, notes: 5000, archived: 1 };
function dealValues(data, partial = false) {
    fields(data, DEAL_FIELDS);
    const r = {};
    for (const [k, l] of Object.entries(DEAL_FIELDS)) {
        if (partial && !Object.hasOwn(data, k))
            continue;
        if (k === 'contact_id') {
            r[k] = data[k] === undefined || data[k] === null || data[k] === '' ? null : id(data[k]);
        }
        else if (k === 'price') {
            const raw = data[k] === undefined || data[k] === null || data[k] === '' ? 0 : Number(data[k]);
            if (!Number.isFinite(raw) || raw < 0 || raw > 100000000)
                fail('price must be between 0 and 100,000,000');
            r[k] = Math.round(raw);
        }
        else if (k === 'commission_rate') {
            const raw = data[k] === undefined || data[k] === null || data[k] === '' ? 3.0 : Number(data[k]);
            if (!Number.isFinite(raw) || raw < 0 || raw > 25)
                fail('commission_rate must be between 0 and 25');
            r[k] = Math.round(raw * 100) / 100;
        }
        else if (k === 'inspection_date' || k === 'appraisal_date' || k === 'closing_date') {
            r[k] = calendarDate(data[k], k);
        }
        else if (k === 'archived') {
            if (data[k] === undefined) {
                if (!partial) r[k] = 0;
            }
            else if (data[k] === 0 || data[k] === 1 || typeof data[k] === 'boolean')
                r[k] = Number(data[k]);
            else
                fail('archived must be boolean or 0/1');
        }
        else if (k === 'side') {
            const side = text(data[k], k, l) || 'Buyer';
            if (!DEAL_SIDES.includes(side))
                fail('side must be Buyer, Seller, Dual, or Lease');
            r[k] = side;
        }
        else if (k === 'stage') {
            const stage = text(data[k], k, l) || 'New Lead';
            if (!DEAL_STAGES.includes(stage))
                fail('Unsupported deal stage');
            r[k] = stage;
        }
        else {
            r[k] = text(data[k], k, l, k === 'title');
        }
    }
    if (!partial) {
        r.side ||= 'Buyer';
        r.stage ||= 'New Lead';
        if (r.price === undefined) r.price = 0;
        if (r.commission_rate === undefined) r.commission_rate = 3.0;
    }
    return r;
}
async function dealSelectRow(DB, n) {
    const r = await first(DB, "SELECT d.*, trim(COALESCE(c.first_name,'')||' '||COALESCE(c.last_name,'')) AS contact_name, COALESCE(c.phone,'') AS contact_phone, COALESCE(c.email,'') AS contact_email FROM deals d LEFT JOIN contacts c ON c.id=d.contact_id WHERE d.id=?", [n]);
    if (!r) fail('Not found', 404);
    return r;
}
async function body(request) { const raw = await request.text(); if (new TextEncoder().encode(raw).length > 10000000)
    fail('Request is too large', 413); try {
    return object(JSON.parse(raw || '{}'));
}
catch (e) {
    if (e instanceof InputError)
        throw e;
    fail('Malformed JSON');
} }
const statement = (DB, sql, args = []) => DB.prepare(sql).bind(...args);
const all = async (DB, sql, args = []) => (await statement(DB, sql, args).all()).results;
const first = (DB, sql, args = []) => statement(DB, sql, args).first();
async function existing(DB, table, n) { const r = await first(DB, `SELECT * FROM ${table} WHERE id=?`, [n]); if (!r)
    fail('Not found', 404); return r; }
async function insert(DB, table, values) { const keys = Object.keys(values); const r = await statement(DB, `INSERT INTO ${table}(${keys.join(',')}) VALUES(${keys.map(() => '?').join(',')})`, Object.values(values)).run(); return existing(DB, table, r.meta.last_row_id); }
async function importContacts(DB, incoming) {
    if (!Array.isArray(incoming) || !incoming.length)
        fail('No contacts were found in that file');
    if (incoming.length > 5000)
        fail('Import up to 5,000 contacts at a time');
    let invalid = 0;
    const prepared = [];
    for (const item of incoming) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) {
            invalid++;
            continue;
        }
        fields(item, IMPORT);
        const contact = {};
        for (const [field, limit] of Object.entries(IMPORT))
            contact[field] = text(item[field], field, limit);
        if (!contact.first_name && contact.last_name) {
            contact.first_name = contact.last_name;
            contact.last_name = '';
        }
        if (!contact.first_name) {
            invalid++;
            continue;
        }
        contact.email = contact.email.toLowerCase();
        contact.type ||= 'Prospect';
        contact.source ||= 'Imported contact';
        prepared.push(contact);
    }
    const keys = Object.keys(IMPORT);
    const time = stamp();
    const statements = [];
    // Chunk by both record count and UTF-8 bytes, including JSON escapes.
    // Keep every bound value below 1 MB, within D1's 2 MB limit.
    const sql = `WITH incoming AS (
    SELECT DISTINCT ${keys.map(k => `json_extract(value, '$.${k}') AS ${k}`).join(',')}
    FROM json_each(?)
  ) INSERT INTO contacts(${keys.join(',')},stage,email_permission,created_at,updated_at)
    SELECT ${keys.map(k => `incoming.${k}`).join(',')},'New','Not asked',?,?
    FROM incoming WHERE NOT EXISTS (
      SELECT 1 FROM contacts WHERE archived=0 AND
      ${keys.map(k => `contacts.${k}=incoming.${k}`).join(' AND ')}
    )`;
    let chunk = [], bytes = 2;
    const flush = () => {
        if (chunk.length)
            statements.push(statement(DB, sql, ['[' + chunk.join(',') + ']', time, time]));
        chunk = [];
        bytes = 2;
    };
    for (const contact of prepared) {
        const encoded = JSON.stringify(contact);
        const size = new TextEncoder().encode(encoded).length;
        if (chunk.length && (chunk.length === 100 || bytes + size + 1 > 1000000))
            flush();
        chunk.push(encoded);
        bytes += size + 1;
    }
    flush();
    // D1 batch is transactional: later chunk failure rolls back earlier chunks.
    const results = statements.length ? await DB.batch(statements) : [];
    const imported = results.reduce((count, result) => count + Number(result.meta.changes), 0);
    return { imported, duplicates_skipped: prepared.length - imported, invalid_skipped: invalid };
}
function csvCell(value) { let v = String(value ?? ''); if (/^[\s]*[=+\-@]/.test(v) || /^[\t\r\n]/.test(v))
    v = "'" + v; return '"' + v.replaceAll('"', '""') + '"'; }
export async function handleApi(request, env) {
    try {
        const url = new URL(request.url), path = url.pathname, method = request.method, DB = env.DB;
        if (method === 'GET') {
            if (path === '/api/runtime')
                return json({ hosted: true, assistant: Boolean(env.AI), voice: false, backup: 'download' });
            if (path === '/api/health')
                return json({ ok: true });
            if (path === '/api/desk') {
                const timeZone = env.TIME_ZONE || 'America/New_York';
                const today = deskToday(env);
                const [hasDeals, hasOccasions] = await Promise.all([hasDealsTable(DB), hasOccasionColumns(DB)]);
                const stmts = [
                    statement(DB, 'SELECT * FROM contacts WHERE archived=0 ORDER BY updated_at DESC'),
                    statement(DB, "SELECT t.*,trim(c.first_name||' '||c.last_name) AS contact_name FROM tasks t LEFT JOIN contacts c ON c.id=t.contact_id WHERE t.completed_at IS NULL ORDER BY due_at IS NULL,due_at,t.id DESC"),
                    statement(DB, "SELECT t.*,trim(c.first_name||' '||c.last_name) AS contact_name FROM tasks t LEFT JOIN contacts c ON c.id=t.contact_id WHERE t.completed_at IS NOT NULL ORDER BY t.completed_at DESC LIMIT 30"),
                    statement(DB, 'SELECT * FROM campaigns ORDER BY updated_at DESC'),
                ];
                if (hasDeals) {
                    stmts.push(statement(DB, "SELECT d.*, trim(COALESCE(c.first_name,'')||' '||COALESCE(c.last_name,'')) AS contact_name, COALESCE(c.phone,'') AS contact_phone, COALESCE(c.email,'') AS contact_email FROM deals d LEFT JOIN contacts c ON c.id=d.contact_id WHERE d.archived=0 ORDER BY d.closing_date='', d.closing_date ASC, d.updated_at DESC"));
                }
                const results = await DB.batch(stmts);
                const contacts = results[0].results;
                const tasks = results[1].results;
                const completedTasks = results[2].results;
                const campaigns = results[3].results;
                const deals = hasDeals ? results[4].results : [];
                const occasions = hasOccasions ? await occasionRows(DB, today, 30) : [];
                const activeDealsList = deals.filter(d => d.stage !== 'Closed / Past Client');
                const activeVolume = activeDealsList.reduce((sum, d) => sum + (Number(d.price) || 0), 0);
                const estGci = Math.round(activeDealsList.reduce((sum, d) => sum + ((Number(d.price) || 0) * ((Number(d.commission_rate) || 0) / 100)), 0));
                const horizon30 = new Date(Date.parse(today + 'T12:00:00Z') + 30 * 86400000).toISOString().slice(0, 10);
                const closingSoon = activeDealsList.filter(d => d.closing_date && d.closing_date >= today && d.closing_date <= horizon30).length;
                const summary = {
                    contacts: contacts.length,
                    active: contacts.filter(c => c.stage === 'Active' || c.stage === 'Under Contract').length,
                    due: tasks.filter(t => !t.due_at || String(t.due_at).slice(0, 10) <= today).length,
                    overdueFollowUps: contacts.filter(c => c.next_follow_up_at && String(c.next_follow_up_at).slice(0, 10) <= today).length,
                    activeDeals: activeDealsList.length,
                    activeVolume,
                    estGci,
                    closingSoon,
                };
                return json({ summary, tasks, completedTasks, contacts, deals, campaigns, occasions, timeZone, today });
            }
            if (path === '/api/deals') {
                if (!await hasDealsTable(DB)) return json([]);
                const archived = url.searchParams.get('archived') || '0';
                if (!['0', '1'].includes(archived)) fail('archived must be 0 or 1');
                const stage = text(url.searchParams.get('stage'), 'stage', 40);
                const contactRaw = url.searchParams.get('contact_id') || '';
                let sql = "SELECT d.*, trim(COALESCE(c.first_name,'')||' '||COALESCE(c.last_name,'')) AS contact_name, COALESCE(c.phone,'') AS contact_phone, COALESCE(c.email,'') AS contact_email FROM deals d LEFT JOIN contacts c ON c.id=d.contact_id WHERE d.archived=" + archived;
                const args = [];
                if (stage) { sql += ' AND d.stage=?'; args.push(stage); }
                if (contactRaw) { sql += ' AND d.contact_id=?'; args.push(id(contactRaw)); }
                sql += " ORDER BY d.closing_date='', d.closing_date ASC, d.updated_at DESC";
                return json(await all(DB, sql, args));
            }
            if (path === '/api/occasions') {
                const days = Math.min(Math.max(Number(url.searchParams.get('days')) || 30, 1), 180);
                return json(await occasionRows(DB, deskToday(env), days));
            }
            if (path === '/api/calendar.ics')
                return handleCalendarFeed(request, env);
            if (path === '/api/contacts') {
                const q = text(url.searchParams.get('q'), 'q', 250), stage = text(url.searchParams.get('stage'), 'stage', 50), type = text(url.searchParams.get('type'), 'type', 50);
                const archived = url.searchParams.get('archived') || '0';
                if (!['0', '1'].includes(archived)) fail('archived must be 0 or 1');
                const quietRaw = url.searchParams.get('quiet_days') || '';
                let quietDays = 0;
                if (quietRaw) {
                    if (!/^[1-9]\d*$/.test(quietRaw) || Number(quietRaw) > 3650) fail('quiet_days must be a valid number of days');
                    quietDays = Number(quietRaw);
                }
                const sort = url.searchParams.get('sort') || 'updated';
                const SORT_ORDERS = {
                    updated: 'ORDER BY updated_at DESC',
                    name: 'ORDER BY lower(first_name), lower(last_name), id',
                    followup: 'ORDER BY next_follow_up_at IS NULL, next_follow_up_at, updated_at DESC',
                    quiet: "ORDER BY COALESCE(NULLIF(last_contact_at,''), created_at) ASC, id",
                };
                if (!Object.hasOwn(SORT_ORDERS, sort)) fail('Unsupported sort option');
                const orderBy = SORT_ORDERS[sort];
                let sql = 'SELECT * FROM contacts WHERE archived=' + archived, args = [];
                if (q) {
                    sql += " AND (" + ["first_name||' '||last_name", 'email', 'phone', 'street_address', 'address_line_2', 'city', 'state', 'postal_code'].map(k => `instr(lower(${k}), lower(?)) > 0`).join(' OR ') + ')';
                    args = Array(8).fill(q);
                }
                if (stage) {
                    sql += ' AND stage=?';
                    args.push(stage);
                }
                if (type) {
                    sql += ' AND type=?';
                    args.push(type);
                }
                if (quietDays) {
                    const cutoff = new Date(Date.parse(deskToday(env) + 'T12:00:00Z') - quietDays * 86400000).toISOString().slice(0, 10);
                    sql += " AND date(COALESCE(NULLIF(last_contact_at,''), created_at)) <= date(?)";
                    args.push(cutoff);
                }
                return json(await all(DB, `${sql} ${orderBy}`, args));
            }
            if (path === '/api/tasks') {
                const includeCompleted = url.searchParams.get('include_completed') === '1';
                return json(await all(DB, includeCompleted
                    ? "SELECT t.*,trim(c.first_name||' '||c.last_name) AS contact_name FROM tasks t LEFT JOIN contacts c ON c.id=t.contact_id ORDER BY t.completed_at IS NOT NULL, t.due_at IS NULL, t.due_at, t.id DESC LIMIT 200"
                    : "SELECT t.*,trim(c.first_name||' '||c.last_name) AS contact_name FROM tasks t LEFT JOIN contacts c ON c.id=t.contact_id WHERE t.completed_at IS NULL ORDER BY due_at IS NULL,due_at,t.id DESC"));
            }
            if(path==='/api/campaigns/audience')return json(audienceRows(await all(DB,`SELECT ${AUDIENCE_COLUMNS} FROM contacts ORDER BY first_name,last_name,id`)));
            const receipt=/^\/api\/campaigns\/batches\/([^/]+)$/.exec(path);if(receipt){const saved=await batchReceipt(DB,receipt[1]);return saved?json(saved):json({error:'No saved group found.'},404)}
            if (path === '/api/campaigns')
                return json(await all(DB, 'SELECT * FROM campaigns ORDER BY updated_at DESC'));
            if (path === '/api/summary') {
                const today = new Intl.DateTimeFormat('en-CA', { timeZone: env.TIME_ZONE || 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
                const results = await DB.batch([statement(DB, 'SELECT COUNT(*) AS n FROM contacts WHERE archived=0'), statement(DB, "SELECT COUNT(*) AS n FROM contacts WHERE archived=0 AND stage IN ('Active','Under Contract')"), statement(DB, 'SELECT COUNT(*) AS n FROM tasks WHERE completed_at IS NULL AND (due_at IS NULL OR date(due_at)<=date(?))', [today]), statement(DB, 'SELECT COUNT(*) AS n FROM contacts WHERE archived=0 AND next_follow_up_at IS NOT NULL AND date(next_follow_up_at)<=date(?)', [today])]);
                return json({ ...Object.fromEntries(['contacts', 'active', 'due', 'overdueFollowUps'].map((k, i) => [k, results[i].results[0].n])), timeZone: env.TIME_ZONE || 'America/New_York' });
            }
            const timeline = /^\/api\/contacts\/([^/]+)\/timeline$/.exec(path);
            if (timeline) {
                const n = id(timeline[1]);
                await existing(DB, 'contacts', n);
                const hasDeals = await hasDealsTable(DB);
                const stmts = [
                    statement(DB, 'SELECT * FROM activities WHERE contact_id=? ORDER BY occurred_at DESC LIMIT 100', [n]),
                    statement(DB, 'SELECT * FROM tasks WHERE contact_id=? ORDER BY completed_at IS NOT NULL, due_at IS NULL, due_at, id DESC LIMIT 100', [n]),
                ];
                if (hasDeals) stmts.push(statement(DB, 'SELECT * FROM deals WHERE contact_id=? AND archived=0 ORDER BY updated_at DESC', [n]));
                const res = await DB.batch(stmts);
                return json({ activities: res[0].results, tasks: res[1].results, deals: hasDeals ? res[2].results : [] });
            }
            const activity = /^\/api\/contacts\/([^/]+)\/activity$/.exec(path);
            if (activity) {
                const n = id(activity[1]);
                await existing(DB, 'contacts', n);
                return json(await all(DB, 'SELECT * FROM activities WHERE contact_id=? ORDER BY occurred_at DESC', [n]));
            }
            if (path === '/api/export/contacts.csv') {
                const cols = await hasOccasionColumns(DB) ? EXPORT_WITH_OCCASIONS : EXPORT_BASE;
                const rows = await all(DB, `SELECT ${cols.join(',')} FROM contacts WHERE archived=0 ORDER BY last_name,first_name`);
                return new Response(cols.join(',') + '\r\n' + rows.map(r => cols.map(k => csvCell(r[k])).join(',')).join('\r\n'), { headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename=matt-realty-contacts.csv', 'Cache-Control': 'no-store' } });
            }
        }
        if (method === 'POST') {
            const data = await body(request);
            if(path==='/api/campaigns/group-drafts'){const saved=await saveGroupDrafts(DB,data);return json(saved,saved.created?201:200)}
            if (path === '/api/contacts') {
                const time = stamp();
                const values = contactValues(data);
                if (!await hasOccasionColumns(DB)) {
                    if (values.birthday || values.anniversary) fail('Occasion dates require the latest database migration.', 503);
                    delete values.birthday;
                    delete values.anniversary;
                }
                return json(await insert(DB, 'contacts', { ...values, created_at: time, updated_at: time }), 201);
            }
            if (path === '/api/import/contacts') {
                fields(data, { contacts: 1 });
                return json(await importContacts(DB, data.contacts), 201);
            }
            if (path === '/api/deals') {
                if (!await hasDealsTable(DB)) fail('Deals require the latest database migration.', 503);
                const values = dealValues(data);
                if (values.contact_id) await existing(DB, 'contacts', values.contact_id);
                const time = stamp();
                const inserted = await insert(DB, 'deals', { ...values, created_at: time, updated_at: time });
                return json(await dealSelectRow(DB, inserted.id), 201);
            }
            if (path === '/api/tasks') {
                fields(data, { contact_id: 1, title: 300, due_at: 40, priority: 30 });
                const contact_id = data.contact_id === undefined || data.contact_id === null || data.contact_id === '' ? null : id(data.contact_id);
                if (contact_id)
                    await existing(DB, 'contacts', contact_id);
                return json(await insert(DB, 'tasks', { contact_id, title: text(data.title, 'title', 300, true), due_at: date(data.due_at, 'due_at'), priority: text(data.priority, 'priority', 30) || 'Normal', created_at: stamp() }), 201);
            }
            if (path === '/api/campaigns') {
                if(parseGroupAudience(data.audience))fail('Create groups with the recipient chooser, or copy as an individual draft.');
                fields(data, { name: 200, channel: 30, audience: 200, subject: 300, body: 20000 });
                const time = stamp();
                return json(await insert(DB, 'campaigns', { name: text(data.name, 'name', 200, true), channel: text(data.channel, 'channel', 30) || 'Email', audience: text(data.audience, 'audience', 200) || 'All opted-in contacts', subject: text(data.subject, 'subject', 300), body: text(data.body, 'body', 20000), status: 'Draft', created_at: time, updated_at: time }), 201);
            }
            const timeline = /^\/api\/contacts\/([^/]+)\/timeline$/.exec(path);
            if (timeline) {
                const n = id(timeline[1]);
                await existing(DB, 'contacts', n);
                const hasDeals = await hasDealsTable(DB);
                const stmts = [
                    statement(DB, 'SELECT * FROM activities WHERE contact_id=? ORDER BY occurred_at DESC LIMIT 100', [n]),
                    statement(DB, 'SELECT * FROM tasks WHERE contact_id=? ORDER BY completed_at IS NOT NULL, due_at IS NULL, due_at, id DESC LIMIT 100', [n]),
                ];
                if (hasDeals) stmts.push(statement(DB, 'SELECT * FROM deals WHERE contact_id=? AND archived=0 ORDER BY updated_at DESC', [n]));
                const res = await DB.batch(stmts);
                return json({ activities: res[0].results, tasks: res[1].results, deals: hasDeals ? res[2].results : [] });
            }
            const activity = /^\/api\/contacts\/([^/]+)\/activity$/.exec(path);
            if (activity) {
                fields(data, { kind: 30, summary: 5000 });
                const n = id(activity[1]);
                await existing(DB, 'contacts', n);
                const summary = text(data.summary, 'summary', 5000, true), kind = text(data.kind, 'kind', 30) || 'Note', time = stamp();
                const results = await DB.batch([statement(DB, 'INSERT INTO activities(contact_id,kind,summary,occurred_at) VALUES(?,?,?,?)', [n, kind, summary, time]), statement(DB, 'UPDATE contacts SET last_contact_at=?,updated_at=? WHERE id=?', [time, time, n])]);
                return json({ id: results[0].meta.last_row_id }, 201);
            }
            if (path === '/api/calendar/token') {
                fields(data, { rotate: 1 });
                if (data.rotate !== undefined && typeof data.rotate !== 'boolean')
                    fail('rotate must be boolean');
                return json({ token: data.rotate ? await rotateCalendarToken(DB) : await calendarToken(DB) });
            }
            if (path === '/api/backup') {
                fields(data, {});
                const tables = ['contacts', 'tasks', 'activities', 'campaigns'];
                const extras=['command_research','command_jobs','social_snapshots','deals'];
                const installed=(await DB.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('command_research','command_jobs','social_snapshots','deals')").all()).results;
                tables.push(...extras.filter(name=>installed.some(row=>row.name===name)));
                const results = await DB.batch(tables.map(t => statement(DB, `SELECT * FROM ${t} ORDER BY id`)));
                const version = tables.includes('deals') ? 3 : (tables.length > 4 ? 2 : 1);
                return json({ schema_version: version, ...Object.fromEntries(tables.map((t, i) => [t, results[i].results])), created_at: stamp() }, 200, { 'Content-Disposition': 'attachment; filename=matt-realty-backup.json' });
            }
        }
        if (method === 'PATCH') {
            const campaign = /^\/api\/campaigns\/([^/]+)$/.exec(path);
            if (campaign) {
                const n=id(campaign[1]),data=await body(request);
                const limits={name:200,channel:30,audience:200,subject:300,body:20000};
                fields(data,{...limits,expected_updated_at:40});
                const current=await existing(DB,'campaigns',n);
                if(!parseGroupAudience(current.audience)&&parseGroupAudience(data.audience))fail('Create groups with the recipient chooser.');
                if(parseGroupAudience(current.audience)&&data.channel!==undefined&&data.channel!==current.channel)fail('Group email channels cannot be changed here. Create a copy instead.');
                if(parseGroupAudience(current.audience)&&data.audience!==undefined&&data.audience!==current.audience)fail('Group recipients cannot be changed here. Create a new copy instead.');
                if(current.status!=='Draft')fail('Only drafts can be edited. Create a copy instead.',409);
                const values={};
                for(const key of Object.keys(limits))if(data[key]!==undefined)values[key]=text(data[key],key,limits[key],key==='name');
                if(!Object.keys(values).length)fail('No supported draft fields');
                const expected=text(data.expected_updated_at,'expected_updated_at',40,true);
                values.updated_at=stamp();
                if(values.updated_at===current.updated_at)values.updated_at=new Date(Date.parse(values.updated_at)+1).toISOString();
                const result=await statement(DB,`UPDATE campaigns SET ${Object.keys(values).map(k=>`${k}=?`).join(',')} WHERE id=? AND status='Draft' AND updated_at=?`,[...Object.values(values),n,expected]).run();
                if(!result.meta.changes)fail('This draft changed elsewhere. Reopen it before saving.',409);
                return json(await existing(DB,'campaigns',n));
            }
            const dealMatch = /^\/api\/deals\/([^/]+)$/.exec(path);
            if (dealMatch) {
                if (!await hasDealsTable(DB)) fail('Deals require the latest database migration.', 503);
                const n = id(dealMatch[1]), data = await body(request);
                const values = dealValues(data, true);
                if (!Object.keys(values).length) fail('No supported fields');
                if (values.contact_id) await existing(DB, 'contacts', values.contact_id);
                await existing(DB, 'deals', n);
                values.updated_at = stamp();
                await statement(DB, `UPDATE deals SET ${Object.keys(values).map(k => `${k}=?`).join(',')} WHERE id=?`, [...Object.values(values), n]).run();
                return json(await dealSelectRow(DB, n));
            }
            const match = /^\/api\/(contacts|tasks)\/([^/]+)$/.exec(path);
            if (match) {
                const table = match[1], n = id(match[2]), data = await body(request);
                let values;
                if (table === 'contacts') {
                    values = contactValues(data, true);
                    if (!await hasOccasionColumns(DB)) {
                        if (values.birthday || values.anniversary) fail('Occasion dates require the latest database migration.', 503);
                        delete values.birthday;
                        delete values.anniversary;
                    }
                    if (!Object.keys(values).length)
                        fail('No supported fields');
                    values.updated_at = stamp();
                }
                else {
                    fields(data, { completed: 1, due_at: 40, title: 300, priority: 30 });
                    values = {};
                    if (Object.hasOwn(data, 'completed')) {
                        if (typeof data.completed !== 'boolean')
                            fail('completed must be boolean');
                        values.completed_at = data.completed ? stamp() : null;
                    }
                    if (Object.hasOwn(data, 'due_at'))
                        values.due_at = date(data.due_at, 'due_at');
                    if (Object.hasOwn(data, 'title'))
                        values.title = text(data.title, 'title', 300, true);
                    if (Object.hasOwn(data, 'priority')) {
                        const priority = text(data.priority, 'priority', 30, true);
                        if (!['Low', 'Normal', 'High'].includes(priority))
                            fail('priority must be Low, Normal, or High');
                        values.priority = priority;
                    }
                    if (!Object.keys(values).length)
                        fail('No supported fields');
                }
                await existing(DB, table, n);
                await statement(DB, `UPDATE ${table} SET ${Object.keys(values).map(k => `${k}=?`).join(',')} WHERE id=?`, [...Object.values(values), n]).run();
                return json(table === 'contacts' ? await existing(DB, table, n) : { ok: true, task: await existing(DB, table, n) });
            }
        }
        return json({ error: 'Not found' }, 404);
    }
    catch (error) {
        if (error instanceof InputError || error instanceof AudienceError)
            return json({ error: error.message }, error.status);
        return json({ error: 'Database request failed' }, 500);
    }
}
