// Calendar feed and occasion helpers. Dates stay as YYYY-MM-DD strings.
const TOKEN_KEY = 'calendar_token';
const FEED_WINDOW_DAYS = 90;

export function deskToday(env) {
    return new Intl.DateTimeFormat('en-CA', {
        timeZone: env?.TIME_ZONE || 'America/New_York',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
    }).format(new Date());
}

export function newCalendarToken() {
    const bytes = new Uint8Array(24);
    crypto.getRandomValues(bytes);
    return [...bytes].map(b => b.toString(16).padStart(2, '0')).join('');
}

function timingSafeEqualString(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length)
        return false;
    let diff = 0;
    for (let i = 0; i < a.length; i++)
        diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
    return diff === 0;
}

async function readToken(DB) {
    const row = await DB.prepare('SELECT value FROM settings WHERE key=?').bind(TOKEN_KEY).first();
    return typeof row?.value === 'string' ? row.value : '';
}

export async function calendarToken(DB) {
    const existing = await readToken(DB);
    if (existing)
        return existing;
    const token = newCalendarToken();
    await DB.prepare('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)').bind(TOKEN_KEY, token).run();
    return token;
}

export async function rotateCalendarToken(DB) {
    const token = newCalendarToken();
    await DB.prepare('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)').bind(TOKEN_KEY, token).run();
    return token;
}

export async function validCalendarToken(request, DB) {
    try {
        const token = new URL(request.url).searchParams.get('token') || '';
        if (!/^[0-9a-f]{48}$/.test(token))
            return false;
        const stored = await readToken(DB);
        return Boolean(stored) && timingSafeEqualString(stored, token);
    }
    catch {
        // Missing table or read failure never grants access.
        return false;
    }
}

function isLeapYear(year) {
    return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function resolveYearMonthDay(year, monthDay) {
    if (monthDay === '02-29' && !isLeapYear(year))
        return `${year}-02-28`;
    return `${year}-${monthDay}`;
}

// Next occurrence of a yearly occasion (birthday/anniversary) on or after today.
export function nextOccurrence(day, today) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !/^\d{4}-\d{2}-\d{2}$/.test(today))
        return null;
    const monthDay = day.slice(5);
    const year = Number(today.slice(0, 4));
    let date = resolveYearMonthDay(year, monthDay);
    if (date < today)
        date = resolveYearMonthDay(year + 1, monthDay);
    const parsed = Date.parse(`${date}T12:00:00Z`);
    const parsedToday = Date.parse(`${today}T12:00:00Z`);
    if (!Number.isFinite(parsed) || !Number.isFinite(parsedToday))
        return null;
    const daysUntil = Math.round((parsed - parsedToday) / 86400000);
    return { date, daysUntil };
}

export function upcomingOccasions(rows, today, days = 30) {
    const occasions = [];
    for (const row of rows) {
        for (const [value, kind] of [[row.birthday, 'Birthday'], [row.anniversary, 'Anniversary']]) {
            if (!value)
                continue;
            const next = nextOccurrence(value, today);
            if (next && next.daysUntil >= 0 && next.daysUntil <= days) {
                occasions.push({
                    contact_id: row.id,
                    name: [row.first_name, row.last_name].filter(Boolean).join(' '),
                    kind,
                    date: next.date,
                    days_until: next.daysUntil,
                });
            }
        }
    }
    return occasions.sort((a, b) => a.days_until - b.days_until || a.name.localeCompare(b.name));
}

export async function hasOccasionColumns(DB) {
    try {
        const cols = (await DB.prepare('PRAGMA table_info(contacts)').all()).results || [];
        return cols.some(c => c.name === 'birthday') && cols.some(c => c.name === 'anniversary');
    }
    catch {
        return false;
    }
}

export async function hasDealsTable(DB) {
    try {
        const row = await DB.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='deals'").first();
        return Boolean(row?.name);
    }
    catch {
        return false;
    }
}

const DEALS_DDL = [
    `CREATE TABLE IF NOT EXISTS deals (
  id INTEGER PRIMARY KEY,
  contact_id INTEGER REFERENCES contacts(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  side TEXT NOT NULL DEFAULT 'Buyer',
  stage TEXT NOT NULL DEFAULT 'New Lead',
  property_address TEXT NOT NULL DEFAULT '',
  target_area TEXT NOT NULL DEFAULT '',
  price INTEGER NOT NULL DEFAULT 0,
  commission_rate REAL NOT NULL DEFAULT 3.0,
  inspection_date TEXT NOT NULL DEFAULT '',
  appraisal_date TEXT NOT NULL DEFAULT '',
  closing_date TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  archived INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
)`,
    'CREATE INDEX IF NOT EXISTS idx_deals_stage ON deals(stage) WHERE archived=0',
    'CREATE INDEX IF NOT EXISTS idx_deals_contact ON deals(contact_id) WHERE archived=0',
    'CREATE INDEX IF NOT EXISTS idx_deals_closing ON deals(closing_date) WHERE archived=0',
];

export async function ensureDealsTable(DB) {
    if (await hasDealsTable(DB))
        return true;
    await DB.batch(DEALS_DDL.map(sql => DB.prepare(sql)));
    return true;
}

export async function occasionRows(DB, today, days = 30) {
    if (!await hasOccasionColumns(DB))
        return [];
    const rows = await DB.prepare("SELECT id,first_name,last_name,birthday,anniversary FROM contacts WHERE archived=0 AND (birthday!='' OR anniversary!='')").all();
    return upcomingOccasions(rows.results, today, days);
}

const icsEscape = (value) => String(value ?? '').replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r\n|\r|\n/g, '\\n');
const icsDay = (day) => /^\d{4}-\d{2}-\d{2}$/.test(day) ? day.replaceAll('-', '') : '';

function icsEvent({ uid, day, summary, description = '' }) {
    const formatted = icsDay(day);
    if (!formatted)
        return '';
    const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15) + 'Z';
    return 'BEGIN:VEVENT\r\n' +
        `UID:${uid}\r\n` +
        `DTSTAMP:${stamp}\r\n` +
        `DTSTART;VALUE=DATE:${formatted}\r\n` +
        `SUMMARY:${icsEscape(summary)}\r\n` +
        (description ? `DESCRIPTION:${icsEscape(description)}\r\n` : '') +
        'END:VEVENT\r\n';
}

/** @param {{ tasks?: any[], followUps?: any[], occasions?: any[], deals?: any[] }} data */
export function buildCalendar({ tasks = [], followUps = [], occasions = [], deals = [] }) {
    const events = [];
    for (const task of tasks)
        events.push(icsEvent({
            uid: `task-${task.id}@matt-realty-desk`,
            day: String(task.due_at || '').slice(0, 10),
            summary: `Reminder: ${task.title}${task.contact_name ? ` (${task.contact_name})` : ''}`,
            description: task.contact_name ? `Reminder for ${task.contact_name}.` : 'Reminder.',
        }));
    for (const contact of followUps)
        events.push(icsEvent({
            uid: `contact-${contact.id}-followup@matt-realty-desk`,
            day: String(contact.next_follow_up_at || '').slice(0, 10),
            summary: `Follow up: ${[contact.first_name, contact.last_name].filter(Boolean).join(' ')}`,
            description: 'Relationship follow-up due.',
        }));
    for (const occasion of occasions)
        events.push(icsEvent({
            uid: `contact-${occasion.contact_id}-${occasion.kind.toLowerCase()}@matt-realty-desk`,
            day: occasion.date,
            summary: `${occasion.name}: ${occasion.kind.toLowerCase()}`,
            description: `${occasion.kind} for ${occasion.name}.`,
        }));
    for (const deal of deals) {
        const label = deal.property_address || deal.title;
        const who = deal.contact_name ? ` (${deal.contact_name})` : '';
        for (const [key, kind] of [['inspection_date', 'Inspection'], ['appraisal_date', 'Appraisal'], ['closing_date', 'Closing']]) {
            if (!deal[key])
                continue;
            events.push(icsEvent({
                uid: `deal-${deal.id}-${key}@matt-realty-desk`,
                day: String(deal[key]).slice(0, 10),
                summary: `${kind}: ${label}${who}`,
                description: `${deal.side || 'Deal'} · ${deal.stage || 'Active'}`,
            }));
        }
    }
    return 'BEGIN:VCALENDAR\r\n' +
        'VERSION:2.0\r\n' +
        'PRODID:-//Matt Realty Desk//EN\r\n' +
        'CALSCALE:GREGORIAN\r\n' +
        'X-WR-CALNAME:Matt Realty Desk\r\n' +
        'X-PUBLISHED-TTL:PT12H\r\n' +
        events.join('') +
        'END:VCALENDAR\r\n';
}

// Serves the feed for signed-in sessions (worker also allows a valid feed token).
export async function handleCalendarFeed(request, env) {
    const url = new URL(request.url);
    const days = Math.min(Math.max(Number(url.searchParams.get('days')) || FEED_WINDOW_DAYS, 1), 180);
    const today = deskToday(env);
    const horizon = new Date(Date.parse(`${today}T12:00:00Z`) + days * 86400000).toISOString().slice(0, 10);
    const hasDeals = await hasDealsTable(env.DB);
    const [tasks, followUps, occasions, deals] = await Promise.all([
        env.DB.prepare("SELECT t.id,t.title,t.due_at,trim(c.first_name||' '||c.last_name) AS contact_name FROM tasks t LEFT JOIN contacts c ON c.id=t.contact_id WHERE t.completed_at IS NULL AND (c.id IS NULL OR c.archived=0) AND t.due_at IS NOT NULL AND date(t.due_at)<=date(?) ORDER BY t.due_at").bind(horizon).all(),
        env.DB.prepare('SELECT id,first_name,last_name,next_follow_up_at FROM contacts WHERE archived=0 AND next_follow_up_at IS NOT NULL AND date(next_follow_up_at)<=date(?) ORDER BY next_follow_up_at').bind(horizon).all(),
        occasionRows(env.DB, today, days),
        hasDeals
            ? env.DB.prepare("SELECT d.id,d.title,d.side,d.stage,d.property_address,d.inspection_date,d.appraisal_date,d.closing_date,trim(c.first_name||' '||c.last_name) AS contact_name FROM deals d LEFT JOIN contacts c ON c.id=d.contact_id WHERE d.archived=0 AND d.stage!='Closed / Past Client' AND ((d.inspection_date!='' AND date(d.inspection_date)<=date(?)) OR (d.appraisal_date!='' AND date(d.appraisal_date)<=date(?)) OR (d.closing_date!='' AND date(d.closing_date)<=date(?))) ORDER BY d.closing_date").bind(horizon, horizon, horizon).all()
            : Promise.resolve({ results: [] }),
    ]);
    return new Response(buildCalendar({ tasks: tasks.results, followUps: followUps.results, occasions, deals: deals.results }), {
        headers: {
            'Content-Type': 'text/calendar; charset=utf-8',
            'Content-Disposition': 'inline; filename="matt-realty-desk.ics"',
            'Cache-Control': 'no-store',
        },
    });
}
