import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve, dirname, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import worker from '../worker.mjs';
import { TestD1 } from './d1-test-adapter.mjs';
import { authFixture } from './auth-fixture.mjs';

// Local test & preview harness; never part of the deployed Worker dependency graph.
const fixture = await authFixture('https://preview-fixture.cloudflareaccess.com');
const DB = new TestD1();
DB.exec(await readFile(new URL('../migrations/0001-crm.sql', import.meta.url), 'utf8'));
for (const file of ['0002-assistant.sql', '0003-social.sql', '0004-command-center.sql', '0005-occasions-and-settings.sql', '0006-realtor-deals.sql']) {
    DB.exec(await readFile(new URL('../migrations/' + file, import.meta.url), 'utf8'));
}

function isoDay(offsetDays) {
    const d = new Date(Date.now() + offsetDays * 86400000);
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}
function isoStamp(offsetDays) {
    return new Date(Date.now() + offsetDays * 86400000).toISOString();
}

function seedRealtorPreview() {
    // 100% synthetic demo records for interactive previewing.
    const contacts = [
        ['Hannah', 'Brooks', 'hannah.brooks@demo.test', '555-014-2101', '412 Maple Ridge Rd', '', 'Oakwood', 'NC', '27511', 'Buyer', 'Under Contract', 'Referral', 'Pre-approved $560k with First Horizon. Loves walkable schools and fenced yard.', 'Subscribed', isoStamp(-1), isoDay(0), '1988-' + isoDay(4).slice(5), '', isoStamp(-18), isoStamp(-1)],
        ['Marcus', 'Delgado', 'marcus.d@demo.test', '555-014-2102', '88 Cedar Crest Ln', '', 'Northside', 'NC', '27513', 'Seller', 'Active', 'Past Client', 'Downsizing after kids graduated. Wants photos ready before spring listing.', 'Subscribed', isoStamp(-2), isoDay(0), '', '2016-' + isoDay(2).slice(5), isoStamp(-32), isoStamp(-2)],
        ['Claire', 'Whitman', 'claire.w@demo.test', '555-014-2103', '', '', 'Oakwood', 'NC', '27511', 'Buyer', 'New', 'Open House', 'Visited Sunday open house at 204 Birch. Looking for 3BR/2BA under $475k.', 'Not asked', null, null, '', '', isoStamp(0), isoStamp(0)],
        ['Devon', 'Patel', 'devon.patel@demo.test', '555-014-2104', '', '', 'Westview', 'NC', '27518', 'Seller', 'New', 'Website Inquiry', 'Asked for a comparative market analysis on 3-bedroom townhome.', 'Not asked', null, null, '', '', isoStamp(-1), isoStamp(-1)],
        ['Rachel', 'Kowalski', 'rachel.k@demo.test', '555-014-2105', '1905 Pinehurst Dr', '', 'Brookfield', 'NC', '27519', 'Buyer', 'Active', 'Zillow Inquiry', 'Relocating from Chicago in May. Needs home office + 2-car garage.', 'Subscribed', isoStamp(-4), isoDay(2), '', '', isoStamp(-24), isoStamp(-3)],
        ['Trevor', 'Alvarez', 'trevor.a@demo.test', '555-014-2106', '715 Sycamore Ct', '', 'Oakwood', 'NC', '27511', 'Seller', 'Under Contract', 'Sign Call', 'Under contract above ask! Inspection items mostly minor.', 'Subscribed', isoStamp(-1), isoDay(1), '', '', isoStamp(-45), isoStamp(-1)],
        ['Nadia', 'Okafor', 'nadia.o@demo.test', '555-014-2107', '302 Willow Bend', '', 'Northside', 'NC', '27513', 'Past Client', 'Closed', 'Referral', 'Closed on Willow Bend in 2024. Great advocate — referred two coworkers.', 'Subscribed', isoStamp(-26), isoDay(-2), '1990-' + isoDay(11).slice(5), '2024-' + isoDay(0).slice(5), isoStamp(-220), isoStamp(-26)],
        ['Greg', 'Sorensen', 'greg.s@demo.test', '555-014-2108', '55 Commerce Way', 'Ste 210', 'Oakwood', 'NC', '27511', 'Referral Partner', 'Nurturing', 'Networking', 'Senior loan officer at Blue Ridge Mortgage. Quick turnarounds on pre-approvals.', 'Subscribed', isoStamp(-19), isoDay(5), '', '', isoStamp(-150), isoStamp(-19)],
        ['Elena', 'Vasquez', 'elena.v@demo.test', '555-014-2109', '1140 Meadowbrook Ave', '', 'Westview', 'NC', '27518', 'Buyer', 'Nurturing', 'Instagram', 'Planning to buy in Q3 once current lease ends. Wants quiet cul-de-sac.', 'Not asked', isoStamp(-38), null, '', '', isoStamp(-65), isoStamp(-38)],
        ['Owen', 'McAllister', 'owen.m@demo.test', '555-014-2110', '940 Harborview Ter', '', 'Lakewood', 'NC', '27502', 'Past Client', 'Closed', 'Past Client', 'Sold Lakewood ranch in 2025. Interested in investment duplex eventually.', 'Subscribed', isoStamp(-48), null, '', '', isoStamp(-300), isoStamp(-48)],
    ];
    for (const c of contacts) {
        DB.prepare(`INSERT INTO contacts(first_name,last_name,email,phone,street_address,address_line_2,city,state,postal_code,type,stage,source,notes,email_permission,last_contact_at,next_follow_up_at,birthday,anniversary,created_at,updated_at)
            VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).bind(...c).run();
    }

    const deals = [
        [1, '412 Maple Ridge — Buyer', 'Buyer', 'Closing', '412 Maple Ridge Rd, Oakwood', 'Oakwood', 545000, 3.0, isoDay(-6), isoDay(2), isoDay(9), 'Clear to close expected Friday. Confirm final walkthrough time.', isoStamp(-18), isoStamp(-1)],
        [6, '715 Sycamore Ct — Listing', 'Seller', 'Under Contract', '715 Sycamore Ct, Oakwood', 'Oakwood', 625000, 2.75, isoDay(3), isoDay(10), isoDay(24), 'Buyer inspection Thursday morning; seller repair credit cap $2,500.', isoStamp(-30), isoStamp(-1)],
        [2, '88 Cedar Crest — Spring Listing', 'Seller', 'Touring / Active', '88 Cedar Crest Ln, Northside', 'Northside', 495000, 3.0, '', '', '', 'Staging consult Tuesday; photographer booked for next week.', isoStamp(-20), isoStamp(-2)],
        [5, 'Brookfield Relocation Search', 'Buyer', 'Touring / Active', '', 'Brookfield / Oakwood', 520000, 3.0, '', '', '', 'Touring 4 properties this Saturday 10am–1pm.', isoStamp(-14), isoStamp(-3)],
        [3, 'Oakwood 3BR Search', 'Buyer', 'New Lead', '', 'Oakwood', 460000, 3.0, '', '', '', 'Met at 204 Birch open house — follow up on lender intro.', isoStamp(0), isoStamp(0)],
        [7, '302 Willow Bend — Closed', 'Buyer', 'Closed / Past Client', '302 Willow Bend, Northside', 'Northside', 435000, 3.0, '', '', isoDay(-365), 'Smooth closing; anniversary check-in today!', isoStamp(-390), isoStamp(-26)],
    ];
    for (const d of deals) {
        DB.prepare(`INSERT INTO deals(contact_id,title,side,stage,property_address,target_area,price,commission_rate,inspection_date,appraisal_date,closing_date,notes,created_at,updated_at)
            VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).bind(...d).run();
    }

    const tasks = [
        [1, 'Confirm appraisal delivery & walkthrough slot', isoDay(0), 'High', null, isoStamp(-2)],
        [6, 'Review buyer inspection response with Trevor', isoDay(0), 'High', null, isoStamp(-1)],
        [2, 'Send updated Northside comps before listing launch', isoDay(-1), 'Normal', null, isoStamp(-4)],
        [5, 'Finalize Saturday 4-home showing route', isoDay(1), 'Normal', null, isoStamp(-2)],
        [8, 'Coffee catch-up with Greg on Q2 rate outlook', isoDay(4), 'Low', null, isoStamp(-5)],
        [7, 'Drop off home anniversary note for Nadia', isoDay(0), 'Normal', null, isoStamp(-1)],
        [1, 'Verify earnest money receipt with closing attorney', isoDay(-2), 'Normal', isoStamp(-1), isoStamp(-7)],
        [2, 'Book staging consultation for 88 Cedar Crest', isoDay(-3), 'Normal', isoStamp(-2), isoStamp(-8)],
    ];
    for (const t of tasks) {
        DB.prepare('INSERT INTO tasks(contact_id,title,due_at,priority,completed_at,created_at) VALUES(?,?,?,?,?,?)').bind(...t).run();
    }

    const activities = [
        [1, 'Call', 'Spoke with Hannah and lender — underwriting cleared conditions; appraisal scheduled.', isoStamp(-1)],
        [1, 'Showing', 'Second walkthrough at 412 Maple Ridge; measured dining room and checked roof age.', isoStamp(-8)],
        [6, 'Meeting', 'Reviewed offer terms with Trevor — accepted $625k with 14-day due diligence.', isoStamp(-5)],
        [2, 'Note', 'Marcus prefers listing photography on a sunny morning; yard crew coming Monday.', isoStamp(-2)],
        [5, 'Text', 'Sent 4 Brookfield listings for Saturday tour; Rachel loved the cul-de-sac option.', isoStamp(-3)],
        [7, 'Call', 'Quick catch-up — Nadia mentioned her brother may move here next fall.', isoStamp(-26)],
    ];
    for (const a of activities) {
        DB.prepare('INSERT INTO activities(contact_id,kind,summary,occurred_at) VALUES(?,?,?,?)').bind(...a).run();
    }

    DB.prepare("INSERT INTO campaigns(name,channel,audience,subject,body,status,created_at,updated_at) VALUES(?,?,?,?,?,'Draft',?,?)").bind(
        'Spring Market Pulse — Oakwood & Northside',
        'Email',
        'All opted-in contacts',
        'Quick Oakwood & Northside spring housing snapshot',
        'Hi there,\n\nInventory is picking up across Oakwood and Northside heading into spring, and well-prepped homes are still seeing strong weekend traffic. Reply anytime if you want a quick neighborhood valuation or tour shortlist.\n\nWarmly,\nMatt',
        isoStamp(-2),
        isoStamp(-1)
    ).run();
}

if (process.env.PREVIEW_SEED === 'realtor') {
    seedRealtorPreview();
} else {
    DB.exec(await readFile(new URL('../demo.sql', import.meta.url), 'utf8'));
}

const host = process.env.PREVIEW_HOST || '127.0.0.1';
const port = Number(process.env.PREVIEW_PORT || 5052);
const assetsRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../static');
const mime = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.webp': 'image/webp' };
const env = {
    ...fixture.env,
    DB,
    ...(process.env.PREVIEW_ASSISTANT === '1' ? { AI: { run: async () => ({ response: 'Synthetic preview draft. Review before using.' }) } } : {}),
    ASSETS: {
        async fetch(request) {
            const path = new URL(request.url).pathname;
            const file = resolve(assetsRoot, `.${path === '/' ? '/index.html' : path}`);
            if (!file.startsWith(`${assetsRoot}/`) && !file.startsWith(`${assetsRoot}\\`))
                return new Response('Not found', { status: 404 });
            try {
                return new Response(await readFile(file), { headers: { 'Content-Type': mime[extname(file)] || 'application/octet-stream' } });
            }
            catch {
                return new Response('Not found', { status: 404 });
            }
        }
    }
};
globalThis.fetch = async () => fixture.keys();
const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req)
        chunks.push(chunk);
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers))
        if (v)
            headers.set(k, Array.isArray(v) ? v.join(',') : v);
    headers.set('Cf-Access-Jwt-Assertion', fixture.token);
    const reqHost = req.headers.host || `${host === '0.0.0.0' ? '127.0.0.1' : host}:${port}`;
    const request = new Request(`http://${reqHost}${req.url}`, { method: req.method, headers, ...(['GET', 'HEAD'].includes(req.method) ? {} : { body: Buffer.concat(chunks) }) });
    const response = await worker.fetch(request, env);
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
});
server.listen(port, host, () => console.log(`Synthetic local preview (${process.env.PREVIEW_SEED || 'default'}): http://${host}:${port}`));
process.on('SIGINT', () => server.close(() => { DB.close(); process.exit(0); }));
process.on('SIGTERM', () => server.close(() => { DB.close(); process.exit(0); }));
