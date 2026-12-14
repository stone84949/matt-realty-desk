import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import worker from '../worker.mjs';
import { handleApi } from '../api.mjs';
import { nextOccurrence, upcomingOccasions, buildCalendar, validCalendarToken } from '../calendar.mjs';
import { TestD1 } from './d1-test-adapter.mjs';
import { authFixture } from './auth-fixture.mjs';

const fixture = await authFixture('https://upgrade-fixture.cloudflareaccess.com');
const originalFetch = globalThis.fetch;
globalThis.fetch = async () => fixture.keys();
after(() => { globalThis.fetch = originalFetch; });

function setupFull(t) {
    const DB = new TestD1();
    t.after(() => DB.close());
    for (const file of ['0001-crm.sql', '0002-assistant.sql', '0003-social.sql', '0004-command-center.sql', '0005-occasions-and-settings.sql']) {
        DB.exec(readFileSync(new URL('../migrations/' + file, import.meta.url), 'utf8'));
    }
    return { ...fixture.env, DB, ASSETS: { fetch: async () => new Response('OK') } };
}

const authed = (path, method = 'GET', body, extra = {}) => new Request(`https://crm.example.test${path}`, {
    method,
    headers: {
        'Cf-Access-Jwt-Assertion': fixture.token,
        Origin: 'https://crm.example.test',
        'Content-Type': 'application/json',
        ...extra,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
});

test('occasions handle leap days cleanly and sort upcoming dates', () => {
    assert.deepEqual(nextOccurrence('1992-02-29', '2026-02-20'), { date: '2026-02-28', daysUntil: 8 });
    assert.deepEqual(nextOccurrence('1992-02-29', '2028-02-20'), { date: '2028-02-29', daysUntil: 9 });
    assert.deepEqual(nextOccurrence('1990-01-05', '2026-12-20'), { date: '2027-01-05', daysUntil: 16 });
    const list = upcomingOccasions([
        { id: 1, first_name: 'Alex', last_name: 'Rivera', birthday: '1988-12-25', anniversary: '2020-12-16' },
        { id: 2, first_name: 'Sam', last_name: 'Lee', birthday: '1991-06-01', anniversary: '' },
    ], '2026-12-14', 30);
    assert.equal(list.length, 2);
    assert.equal(list[0].kind, 'Anniversary');
    assert.equal(list[0].days_until, 2);
    assert.equal(list[1].kind, 'Birthday');
    assert.equal(list[1].days_until, 11);
});

test('calendar feed requires valid token or Access sign-in, excludes archived tasks, and backup excludes token secret', async t => {
    const env = setupFull(t);
    const active = await (await worker.fetch(authed('/api/contacts', 'POST', {
        first_name: 'Jordan',
        last_name: 'Blake',
        next_follow_up_at: '2026-12-20',
        birthday: '1985-12-22',
    }), env)).json();
    const archived = await (await worker.fetch(authed('/api/contacts', 'POST', {
        first_name: 'Old',
        last_name: 'Lead',
    }), env)).json();
    await worker.fetch(authed('/api/tasks', 'POST', { contact_id: active.id, title: 'Call Jordan', due_at: '2026-12-18' }), env);
    await worker.fetch(authed('/api/tasks', 'POST', { contact_id: archived.id, title: 'Hidden task', due_at: '2026-12-18' }), env);
    await worker.fetch(authed(`/api/contacts/${archived.id}`, 'PATCH', { archived: 1 }), env);

    // Anonymous without token is denied
    assert.equal((await worker.fetch(new Request('https://crm.example.test/api/calendar.ics'), env)).status, 401);
    assert.equal((await worker.fetch(new Request('https://crm.example.test/api/calendar.ics?token=' + 'a'.repeat(48)), env)).status, 401);

    // Generate token
    const tokenRes = await worker.fetch(authed('/api/calendar/token', 'POST', {}), env);
    assert.equal(tokenRes.status, 200);
    const { token } = await tokenRes.json();
    assert.match(token, /^[0-9a-f]{48}$/);

    // Token-authenticated feed works without Access header
    const feedRes = await worker.fetch(new Request(`https://crm.example.test/api/calendar.ics?token=${token}&days=90`), env);
    assert.equal(feedRes.status, 200);
    assert.match(feedRes.headers.get('Content-Type'), /text\/calendar/);
    const ics = await feedRes.text();
    assert.match(ics, /BEGIN:VCALENDAR/);
    assert.match(ics, /Call Jordan/);
    assert.match(ics, /Follow up: Jordan Blake/);
    assert.doesNotMatch(ics, /Hidden task/);

    // Rotating revokes old token immediately
    const rotated = await (await worker.fetch(authed('/api/calendar/token', 'POST', { rotate: true }), env)).json();
    assert.notEqual(rotated.token, token);
    assert.equal((await worker.fetch(new Request(`https://crm.example.test/api/calendar.ics?token=${token}`), env)).status, 401);
    assert.equal((await worker.fetch(new Request(`https://crm.example.test/api/calendar.ics?token=${rotated.token}`), env)).status, 200);

    // Portable backup must NEVER expose calendar token or settings table
    const backup = await (await worker.fetch(authed('/api/backup', 'POST', {}), env)).json();
    assert.ok(!('settings' in backup));
    assert.ok(!JSON.stringify(backup).includes(rotated.token));
});

test('contacts support birthday/anniversary validation, CSV export, cold-aging filter, and safe sorting', async t => {
    const env = setupFull(t);
    const recent = await (await handleApi(authed('/api/contacts', 'POST', {
        first_name: 'Zoe',
        last_name: 'Adams',
        birthday: '1990-05-12',
        anniversary: '2022-08-19',
    }), env)).json();
    const quiet = await (await handleApi(authed('/api/contacts', 'POST', {
        first_name: 'Ben',
        last_name: 'Clark',
    }), env)).json();
    // Backdate quiet contact to 75 days ago
    const oldStamp = new Date(Date.now() - 75 * 86400000).toISOString();
    env.DB.prepare('UPDATE contacts SET created_at=?, last_contact_at=? WHERE id=?').bind(oldStamp, oldStamp, quiet.id).run();

    // Invalid birthday rejected
    assert.equal((await handleApi(authed(`/api/contacts/${recent.id}`, 'PATCH', { birthday: '2026-02-30' }), env)).status, 400);
    assert.equal((await handleApi(authed(`/api/contacts/${recent.id}`, 'PATCH', { birthday: '2026-05-12T10:00:00Z' }), env)).status, 400);

    // Cold-aging filter
    const quiet60 = await (await handleApi(authed('/api/contacts?quiet_days=60'), env)).json();
    assert.equal(quiet60.length, 1);
    assert.equal(quiet60[0].id, quiet.id);
    const quiet90 = await (await handleApi(authed('/api/contacts?quiet_days=90'), env)).json();
    assert.equal(quiet90.length, 0);
    assert.equal((await handleApi(authed('/api/contacts?quiet_days=abc'), env)).status, 400);

    // Safe sorting (rejects arbitrary strings and Object.prototype keys)
    const byName = await (await handleApi(authed('/api/contacts?sort=name'), env)).json();
    assert.deepEqual(byName.map(c => c.first_name), ['Ben', 'Zoe']);
    assert.equal((await handleApi(authed('/api/contacts?sort=DROP_TABLE'), env)).status, 400);
    assert.equal((await handleApi(authed('/api/contacts?sort=toString'), env)).status, 400);
    assert.equal((await handleApi(authed('/api/contacts?sort=constructor'), env)).status, 400);

    // CSV export includes birthday and anniversary columns post-0005
    const csv = await (await handleApi(authed('/api/export/contacts.csv'), env)).text();
    assert.match(csv, /birthday,anniversary/);
    assert.match(csv, /1990-05-12/);
    assert.match(csv, /2022-08-19/);
});

test('tasks can be rescheduled and edited while validating dates and priority', async t => {
    const env = setupFull(t);
    const task = await (await handleApi(authed('/api/tasks', 'POST', { title: 'Call seller', due_at: '2026-12-14' }), env)).json();

    const snoozed = await handleApi(authed(`/api/tasks/${task.id}`, 'PATCH', { due_at: '2026-12-21', priority: 'High' }), env);
    assert.equal(snoozed.status, 200);
    const body = await snoozed.json();
    assert.equal(body.ok, true);
    assert.equal(body.task.due_at, '2026-12-21');
    assert.equal(body.task.priority, 'High');

    // Invalid priority or date rejected
    assert.equal((await handleApi(authed(`/api/tasks/${task.id}`, 'PATCH', { priority: 'Urgent' }), env)).status, 400);
    assert.equal((await handleApi(authed(`/api/tasks/${task.id}`, 'PATCH', { due_at: '2026-02-30' }), env)).status, 400);
    assert.equal((await handleApi(authed(`/api/tasks/${task.id}`, 'PATCH', {}), env)).status, 400);
});

test('pre-0005 databases remain backwards-compatible without breaking contacts or occasions', async t => {
    const DB = new TestD1();
    t.after(() => DB.close());
    DB.exec(readFileSync(new URL('../migrations/0001-crm.sql', import.meta.url), 'utf8'));
    const env = { DB };
    const created = await handleApi(authed('/api/contacts', 'POST', { first_name: 'Legacy' }), env);
    assert.equal(created.status, 201);
    const occ = await handleApi(authed('/api/occasions'), env);
    assert.equal(occ.status, 200);
    assert.deepEqual(await occ.json(), []);
    assert.equal(await validCalendarToken(new Request('https://crm.example.test/api/calendar.ics?token=' + 'a'.repeat(48)), DB), false);
});

test('frontend upgrades fix assistant layout, channel naming, and keep clean calendar builder', () => {
    const assistantJs = readFileSync(new URL('../../static/hosted-assistant.js', import.meta.url), 'utf8');
    assert.match(assistantJs, /grid assistant-grid/);
    assert.doesNotMatch(assistantJs, /two-col/);
    assert.match(assistantJs, /aiCopyAnswer/);
    assert.match(assistantJs, /aiContactSearch/);

    const ccJs = readFileSync(new URL('../../static/command-center.js', import.meta.url), 'utf8');
    assert.match(ccJs, /channel:'Social draft'/);

    const ics = buildCalendar({
        tasks: [{ id: 5, title: 'Call; Alex, check\\note\rline2', due_at: '2026-12-20', contact_name: 'Alex' }],
    });
    assert.match(ics, /SUMMARY:Reminder: Call\\; Alex\\, check\\\\note\\nline2 \(Alex\)/);
});

test('token-authenticated calendar feed catches D1 errors and returns a secured 500', async t => {
    const env = setupFull(t);
    const { token } = await (await worker.fetch(authed('/api/calendar/token', 'POST', {}), env)).json();
    const originalPrepare = env.DB.prepare.bind(env.DB);
    env.DB.prepare = sql => {
        if (sql.includes('FROM tasks')) throw new Error('Simulated D1 outage');
        return originalPrepare(sql);
    };
    const res = await worker.fetch(new Request(`https://crm.example.test/api/calendar.ics?token=${token}`), env);
    assert.equal(res.status, 500);
    assert.equal(res.headers.get('Cache-Control'), 'no-store');
    assert.equal(res.headers.get('X-Content-Type-Options'), 'nosniff');
});
