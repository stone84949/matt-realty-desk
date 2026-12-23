import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import worker from '../worker.mjs';
import { handleApi } from '../api.mjs';
import { buildCalendar, hasDealsTable, ensureDealsTable } from '../calendar.mjs';
import { TestD1 } from './d1-test-adapter.mjs';
import { authFixture } from './auth-fixture.mjs';

const fixture = await authFixture('https://desk10x-fixture.cloudflareaccess.com');
const originalFetch = globalThis.fetch;
globalThis.fetch = async () => fixture.keys();
after(() => { globalThis.fetch = originalFetch; });

function setupFull(t) {
    const DB = new TestD1();
    t.after(() => DB.close());
    for (const file of ['0001-crm.sql', '0002-assistant.sql', '0003-social.sql', '0004-command-center.sql', '0005-occasions-and-settings.sql', '0006-realtor-deals.sql']) {
        DB.exec(readFileSync(new URL('../migrations/' + file, import.meta.url), 'utf8'));
    }
    return {
        ...fixture.env,
        DB,
        ASSETS: {
            fetch: async (req) => {
                const p = new URL(req.url).pathname;
                const ct = p.endsWith('.css') ? 'text/css' : p.endsWith('.js') ? 'text/javascript' : 'text/html';
                return new Response('OK', { headers: { 'Content-Type': ct } });
            },
        },
    };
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

test('deals CRUD, validation, pipeline GCI summary, and schema_version 3 backup restore', async t => {
    const env = setupFull(t);
    const contact = await (await handleApi(authed('/api/contacts', 'POST', {
        first_name: 'Hannah',
        last_name: 'Brooks',
        type: 'Buyer',
        stage: 'Active',
        phone: '555-0101',
    }), env)).json();

    // Create deal
    const createRes = await handleApi(authed('/api/deals', 'POST', {
        contact_id: contact.id,
        title: '412 Maple Ridge — Buyer',
        side: 'Buyer',
        stage: 'Under Contract',
        property_address: '412 Maple Ridge Rd',
        target_area: 'Oakwood',
        price: 500000,
        commission_rate: 3.0,
        inspection_date: '2026-12-26',
        appraisal_date: '2026-12-29',
        closing_date: '2027-01-10',
        notes: 'Pre-approved',
    }), env);
    assert.equal(createRes.status, 201);
    const deal = await createRes.json();
    assert.equal(deal.contact_name, 'Hannah Brooks');
    assert.equal(deal.price, 500000);
    assert.equal(deal.stage, 'Under Contract');

    // Validation rejects invalid side, stage, price, rate, dates, and unknown fields
    for (const bad of [
        { title: 'Bad side', side: 'Commercial' },
        { title: 'Bad stage', stage: 'Random' },
        { title: 'Bad price', price: -5 },
        { title: 'Bad rate', commission_rate: 99 },
        { title: 'Bad closing', closing_date: '2026-02-30' },
        { title: 'Bad key', surprise: 1 },
    ]) {
        assert.equal((await handleApi(authed('/api/deals', 'POST', bad), env)).status, 400);
    }

    // Move deal stage via PATCH
    const patchRes = await handleApi(authed(`/api/deals/${deal.id}`, 'PATCH', { stage: 'Closing', price: 520000 }), env);
    assert.equal(patchRes.status, 200);
    const updated = await patchRes.json();
    assert.equal(updated.stage, 'Closing');
    assert.equal(updated.price, 520000);

    // GET /api/desk returns unified batched payload with volume & GCI
    const deskRes = await handleApi(authed('/api/desk'), env);
    assert.equal(deskRes.status, 200);
    const desk = await deskRes.json();
    assert.equal(desk.contacts.length, 1);
    assert.equal(desk.deals.length, 1);
    assert.equal(desk.summary.activeDeals, 1);
    assert.equal(desk.summary.activeVolume, 520000);
    assert.equal(desk.summary.estGci, 15600);

    // Contact timeline endpoint returns activities, tasks, and deals in 1 request
    await handleApi(authed(`/api/contacts/${contact.id}/activity`, 'POST', { kind: 'Call', summary: 'Discussed inspection' }), env);
    await handleApi(authed('/api/tasks', 'POST', { contact_id: contact.id, title: 'Confirm walkthrough', due_at: '2027-01-09' }), env);
    const tl = await (await handleApi(authed(`/api/contacts/${contact.id}/timeline`), env)).json();
    assert.equal(tl.activities.length, 1);
    assert.equal(tl.tasks.length, 1);
    assert.equal(tl.deals.length, 1);

    // Backup includes deals at schema_version 3 and restores cleanly
    const backup = await (await handleApi(authed('/api/backup', 'POST', {}), env)).json();
    assert.equal(backup.schema_version, 3);
    assert.equal(backup.deals.length, 1);
    assert.equal(backup.deals[0].title, '412 Maple Ridge — Buyer');
});

test('pre-0006 databases stay read-only on GET and auto-initialize deals on POST', async t => {
    const DB = new TestD1();
    t.after(() => DB.close());
    DB.exec(readFileSync(new URL('../migrations/0001-crm.sql', import.meta.url), 'utf8'));
    const env = { DB };
    await handleApi(authed('/api/contacts', 'POST', { first_name: 'Legacy' }), env);

    const deskRes = await handleApi(authed('/api/desk'), env);
    assert.equal(deskRes.status, 200);
    const desk = await deskRes.json();
    assert.equal(desk.contacts.length, 1);
    assert.deepEqual(desk.deals, []);
    assert.equal(desk.summary.activeDeals, 0);

    const dealsGet = await handleApi(authed('/api/deals'), env);
    assert.equal(dealsGet.status, 200);
    assert.deepEqual(await dealsGet.json(), []);
    assert.equal(await hasDealsTable(DB), false);

    const dealsPost = await handleApi(authed('/api/deals', 'POST', { title: 'Auto-init Deal', price: 425000, stage: 'Under Contract' }), env);
    assert.equal(dealsPost.status, 201);
    const created = await dealsPost.json();
    assert.equal(created.title, 'Auto-init Deal');
    assert.equal(created.price, 425000);
    assert.equal(await hasDealsTable(DB), true);

    // Calling ensureDealsTable again is idempotent and preserves existing rows.
    await ensureDealsTable(DB);

    const dealsAfter = await handleApi(authed('/api/deals'), env);
    assert.equal(dealsAfter.status, 200);
    const dealRows = await dealsAfter.json();
    assert.equal(dealRows.length, 1);
    assert.equal(dealRows[0].title, 'Auto-init Deal');

    const backup = await (await handleApi(authed('/api/backup', 'POST', {}), env)).json();
    assert.equal(backup.schema_version, 3);
    assert.equal(backup.deals.length, 1);
    assert.equal(backup.deals[0].title, 'Auto-init Deal');
});

test('worker caches authenticated static assets privately while keeping HTML and API no-store', async t => {
    const env = setupFull(t);
    const jsRes = await worker.fetch(authed('/desk-10x.js'), env);
    assert.equal(jsRes.status, 200);
    assert.match(jsRes.headers.get('Cache-Control'), /private, max-age=300/);
    assert.match(jsRes.headers.get('Vary'), /Cf-Access-Jwt-Assertion/);

    const htmlRes = await worker.fetch(authed('/'), env);
    assert.equal(htmlRes.status, 200);
    assert.equal(htmlRes.headers.get('Cache-Control'), 'no-store');

    const apiRes = await worker.fetch(authed('/api/desk'), env);
    assert.equal(apiRes.status, 200);
    assert.equal(apiRes.headers.get('Cache-Control'), 'no-store');

    // Anonymous static asset is still denied with no-store
    const anonJs = await worker.fetch(new Request('https://crm.example.test/desk-10x.js'), env);
    assert.equal(anonJs.status, 401);
    assert.equal(anonJs.headers.get('Cache-Control'), 'no-store');
});

test('calendar feed includes deal inspection, appraisal, and closing dates cleanly', () => {
    const ics = buildCalendar({
        deals: [{
            id: 9,
            title: '412 Maple Ridge — Buyer',
            side: 'Buyer',
            stage: 'Closing',
            property_address: '412 Maple Ridge Rd',
            inspection_date: '2026-12-26',
            appraisal_date: '2026-12-29',
            closing_date: '2027-01-10',
            contact_name: 'Hannah Brooks',
        }],
    });
    assert.match(ics, /SUMMARY:Inspection: 412 Maple Ridge Rd \(Hannah Brooks\)/);
    assert.match(ics, /SUMMARY:Appraisal: 412 Maple Ridge Rd \(Hannah Brooks\)/);
    assert.match(ics, /SUMMARY:Closing: 412 Maple Ridge Rd \(Hannah Brooks\)/);
});

test('desk-10x.js parses cleanly and formats money, pulse, and outreach scripts accurately', () => {
    const code = readFileSync(new URL('../../static/desk-10x.js', import.meta.url), 'utf8');
    const stubEl = () => ({ addEventListener() {}, classList: { toggle() {}, add() {}, remove() {}, contains() { return false; } }, setAttribute() {} });
    const ctx = vm.createContext({
        $: () => null,
        $$: () => [],
        document: { addEventListener() {}, querySelector: () => null, querySelectorAll: () => [] },
        state: { timeZone: 'America/New_York', todayContacts: [], deals: [], tasks: [], completedTasks: [] },
        CrmToday: { day: v => String(v || '').slice(0, 10), addDays: d => d },
        deskDay: () => '2026-12-23',
        quietDaysFor: c => c._quiet ?? 0,
        date: v => v || '',
        address: c => c.street_address || '',
        DeskProfile: { read: () => ({ display_name: 'Matt', signature: 'Matt — Realty Desk' }) },
        globalThis: {},
    });
    ctx.globalThis = ctx;
    assert.doesNotThrow(() => vm.runInContext(code, ctx));
    const d10 = ctx.Desk10x;
    assert.equal(d10.formatMoney(1450000, true), '$1.45M');
    assert.equal(d10.formatMoney(525000, true), '$525K');
    assert.equal(d10.formatMoney(15600), '$15,600');
    assert.equal(d10.pulseFor({ stage: 'New', last_contact_at: null, _quiet: 0 }).label, 'New lead');
    assert.equal(d10.pulseFor({ stage: 'Active', last_contact_at: '2026-12-01', _quiet: 22 }).label, 'Cooling 22d');
    assert.equal(d10.pulseFor({ stage: 'Active', next_follow_up_at: '2026-12-20', _quiet: 2 }).label, 'Overdue');
    const scripts = d10.buildOutreachScripts(
        { first_name: 'Hannah', type: 'Buyer', stage: 'Under Contract', city: 'Oakwood', last_contact_at: '2026-12-20' },
        { property_address: '412 Maple Ridge Rd', target_area: 'Oakwood', closing_date: '2027-01-10' }
    );
    assert.equal(scripts.length, 8);
    assert.match(scripts.find(s => s.id === 'under-contract').body, /412 Maple Ridge Rd/);
    assert.match(scripts.find(s => s.id === 'speed-lead').body, /Hi Hannah/);
});
