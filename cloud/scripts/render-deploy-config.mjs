import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const PLACEHOLDER_D1_ID = '00000000-0000-0000-0000-000000000000';
export const REQUIRED_ENV_VARS = [
    'CLOUDFLARE_ACCOUNT_ID',
    'CLOUDFLARE_D1_DATABASE_ID',
    'ACCESS_ISSUER',
    'ACCESS_AUDIENCE',
    'ALLOWED_EMAILS',
];

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function parseJsonc(text) {
    let stripped = '';
    let inString = false;
    let escaped = false;
    let inLineComment = false;
    let inBlockComment = false;

    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        const next = text[i + 1];
        if (inLineComment) {
            if (ch === '\n') {
                inLineComment = false;
                stripped += ch;
            }
            continue;
        }
        if (inBlockComment) {
            if (ch === '*' && next === '/') {
                inBlockComment = false;
                i++;
            }
            continue;
        }
        if (inString) {
            stripped += ch;
            if (escaped) {
                escaped = false;
            } else if (ch === '\\') {
                escaped = true;
            } else if (ch === '"') {
                inString = false;
            }
            continue;
        }
        if (ch === '"') {
            inString = true;
            stripped += ch;
            continue;
        }
        if (ch === '/' && next === '/') {
            inLineComment = true;
            i++;
            continue;
        }
        if (ch === '/' && next === '*') {
            inBlockComment = true;
            i++;
            continue;
        }
        stripped += ch;
    }

    let cleaned = '';
    inString = false;
    escaped = false;
    for (let i = 0; i < stripped.length; i++) {
        const ch = stripped[i];
        if (inString) {
            cleaned += ch;
            if (escaped) {
                escaped = false;
            } else if (ch === '\\') {
                escaped = true;
            } else if (ch === '"') {
                inString = false;
            }
            continue;
        }
        if (ch === '"') {
            inString = true;
            cleaned += ch;
            continue;
        }
        if (ch === ',') {
            let j = i + 1;
            while (j < stripped.length && /\s/.test(stripped[j])) {
                j++;
            }
            if (stripped[j] === '}' || stripped[j] === ']') {
                continue;
            }
        }
        cleaned += ch;
    }

    return JSON.parse(cleaned);
}

function readRequiredEnv(env, name) {
    const raw = env?.[name];
    if (typeof raw !== 'string' || raw.trim() === '') {
        return null;
    }
    return raw.trim();
}

function validateIssuer(rawIssuer) {
    const normalized = rawIssuer.replace(/\/+$/, '');
    let parsed;
    try {
        parsed = new URL(normalized);
    } catch {
        throw new Error('Invalid ACCESS_ISSUER: must be a valid https:// URL.');
    }
    if (parsed.protocol !== 'https:' || !parsed.hostname) {
        throw new Error('Invalid ACCESS_ISSUER: must use https://.');
    }
    if (parsed.username || parsed.password || parsed.search || parsed.hash || parsed.pathname !== '/') {
        throw new Error('Invalid ACCESS_ISSUER: must be an origin-only https:// URL without path, query, or credentials.');
    }
    return normalized;
}

function validateAllowedEmails(rawEmails) {
    const entries = rawEmails
        .split(',')
        .map(v => v.trim())
        .filter(Boolean);
    if (entries.length === 0) {
        throw new Error('Invalid ALLOWED_EMAILS: must contain at least one email address.');
    }
    for (const email of entries) {
        if (!EMAIL_RE.test(email)) {
            throw new Error('Invalid ALLOWED_EMAILS: contains a malformed email address.');
        }
    }
    return entries.join(',');
}

export function renderDeployConfig(baseConfig, env = process.env) {
    if (!baseConfig || typeof baseConfig !== 'object' || Array.isArray(baseConfig)) {
        throw new Error('Invalid base wrangler config: expected a JSON object.');
    }
    if (baseConfig.assets?.run_worker_first !== true) {
        throw new Error('Refusing to deploy: assets.run_worker_first must be true.');
    }
    if (baseConfig.preview_urls !== false) {
        throw new Error('Refusing to deploy: preview_urls must be false.');
    }
    if (!Array.isArray(baseConfig.d1_databases) || baseConfig.d1_databases.length === 0) {
        throw new Error('Refusing to deploy: d1_databases must contain at least one database binding.');
    }

    const missing = [];
    const values = {};
    for (const name of REQUIRED_ENV_VARS) {
        const value = readRequiredEnv(env, name);
        if (value === null) {
            missing.push(name);
        } else {
            values[name] = value;
        }
    }
    if (missing.length > 0) {
        throw new Error(`Missing required environment variable(s): ${missing.join(', ')}.`);
    }

    const accountId = values.CLOUDFLARE_ACCOUNT_ID;
    if (accountId.toLowerCase() === PLACEHOLDER_D1_ID || /\s/.test(accountId)) {
        throw new Error('Invalid CLOUDFLARE_ACCOUNT_ID: must be a non-placeholder Cloudflare account ID.');
    }

    const d1DatabaseId = values.CLOUDFLARE_D1_DATABASE_ID;
    if (d1DatabaseId.toLowerCase() === PLACEHOLDER_D1_ID) {
        throw new Error('Invalid CLOUDFLARE_D1_DATABASE_ID: placeholder all-zeros UUID is not allowed.');
    }
    if (!UUID_RE.test(d1DatabaseId)) {
        throw new Error('Invalid CLOUDFLARE_D1_DATABASE_ID: must be a valid UUID.');
    }

    const accessIssuer = validateIssuer(values.ACCESS_ISSUER);

    const accessAudience = values.ACCESS_AUDIENCE;
    if (accessAudience.toLowerCase() === PLACEHOLDER_D1_ID || /\s/.test(accessAudience)) {
        throw new Error('Invalid ACCESS_AUDIENCE: must be a non-placeholder Cloudflare Access audience tag.');
    }

    const allowedEmails = validateAllowedEmails(values.ALLOWED_EMAILS);

    const rendered = structuredClone(baseConfig);
    rendered.account_id = accountId;
    rendered.d1_databases = rendered.d1_databases.map((db, index) => (
        index === 0 ? { ...db, database_id: d1DatabaseId } : { ...db }
    ));
    rendered.vars = {
        ...(rendered.vars && typeof rendered.vars === 'object' ? rendered.vars : {}),
        ACCESS_ISSUER: accessIssuer,
        ACCESS_AUDIENCE: accessAudience,
        ALLOWED_EMAILS: allowedEmails,
    };

    if (
        rendered.assets?.run_worker_first !== true
        || rendered.preview_urls !== false
        || !rendered.account_id
        || !rendered.d1_databases[0]?.database_id
        || rendered.d1_databases[0].database_id.toLowerCase() === PLACEHOLDER_D1_ID
        || !rendered.vars.ACCESS_ISSUER
        || !rendered.vars.ACCESS_AUDIENCE
        || !rendered.vars.ALLOWED_EMAILS
    ) {
        throw new Error('Rendered deploy config failed final security invariants.');
    }

    return rendered;
}

export function renderDeployConfigFile({
    baseConfigPath = new URL('../wrangler.jsonc', import.meta.url),
    outputPath,
    env = process.env,
}) {
    if (typeof outputPath !== 'string' || outputPath.trim() === '') {
        throw new Error('Output path is required.');
    }
    const baseText = readFileSync(baseConfigPath, 'utf8');
    const baseConfig = parseJsonc(baseText);
    const rendered = renderDeployConfig(baseConfig, env);
    const resolvedOutput = resolve(outputPath);
    mkdirSync(dirname(resolvedOutput), { recursive: true });
    writeFileSync(resolvedOutput, `${JSON.stringify(rendered, null, 2)}\n`, {
        encoding: 'utf8',
        mode: 0o600,
    });
    return rendered;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
    const outputPath = process.argv[2];
    if (!outputPath || !outputPath.trim()) {
        process.stderr.write('Usage: node cloud/scripts/render-deploy-config.mjs <output-path>\n');
        process.exit(1);
    }
    try {
        renderDeployConfigFile({ outputPath: outputPath.trim(), env: process.env });
        process.stdout.write('Rendered Cloudflare deploy config.\n');
    } catch (error) {
        process.stderr.write(`${error instanceof Error ? error.message : 'Failed to render deploy config.'}\n`);
        process.exit(1);
    }
}
