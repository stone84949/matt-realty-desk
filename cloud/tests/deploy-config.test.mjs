import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    PLACEHOLDER_D1_ID,
    REQUIRED_ENV_VARS,
    parseJsonc,
    renderDeployConfig,
} from '../scripts/render-deploy-config.mjs';

const WRANGLER_JSONC_PATH = fileURLToPath(new URL('../wrangler.jsonc', import.meta.url));
const RENDER_SCRIPT_PATH = fileURLToPath(new URL('../scripts/render-deploy-config.mjs', import.meta.url));

function loadBaseConfig() {
    return parseJsonc(readFileSync(WRANGLER_JSONC_PATH, 'utf8'));
}

function validEnv(overrides = {}) {
    return {
        CLOUDFLARE_ACCOUNT_ID: 'cf-acct-9f8e7d6c5b4a3210fedcba9876543210',
        CLOUDFLARE_D1_DATABASE_ID: '11111111-2222-3333-4444-555555555555',
        ACCESS_ISSUER: 'https://synthetic-team-9x7k.cloudflareaccess.com/',
        ACCESS_AUDIENCE: 'aud-synthetic-secret-token-8a7b6c5d4e3f2a1b',
        ALLOWED_EMAILS: ' owner@example.test , matt@example.test ',
        ...overrides,
    };
}

test('valid rendering preserves core wrangler fields and injects account, D1, and Access vars', () => {
    const base = loadBaseConfig();
    const env = validEnv();
    const rendered = renderDeployConfig(base, env);

    assert.equal(rendered.name, 'matt-realty-desk-demo');
    assert.equal(rendered.main, 'worker.mjs');
    assert.equal(rendered.compatibility_date, '2026-10-01');
    assert.deepEqual(rendered.ai, { binding: 'AI' });
    assert.equal(rendered.assets.run_worker_first, true);
    assert.equal(rendered.assets.directory, '../static');
    assert.equal(rendered.assets.binding, 'ASSETS');
    assert.equal(rendered.preview_urls, false);
    assert.equal(rendered.d1_databases[0].migrations_dir, 'migrations');
    assert.equal(rendered.d1_databases[0].binding, 'DB');
    assert.equal(rendered.d1_databases[0].database_name, 'matt-realty-desk-demo');

    assert.equal(rendered.account_id, env.CLOUDFLARE_ACCOUNT_ID);
    assert.equal(rendered.d1_databases[0].database_id, env.CLOUDFLARE_D1_DATABASE_ID);
    assert.deepEqual(rendered.vars, {
        ACCESS_ISSUER: 'https://synthetic-team-9x7k.cloudflareaccess.com',
        ACCESS_AUDIENCE: env.ACCESS_AUDIENCE,
        ALLOWED_EMAILS: 'owner@example.test,matt@example.test',
    });

    // Ensure base object was not mutated.
    assert.equal(base.d1_databases[0].database_id, PLACEHOLDER_D1_ID);
    assert.equal(base.vars.ACCESS_ISSUER, '');
});

test('fail-closed rejection when any required env var is missing or blank', () => {
    const base = loadBaseConfig();
    for (const varName of REQUIRED_ENV_VARS) {
        const withoutVar = validEnv();
        delete withoutVar[varName];
        assert.throws(
            () => renderDeployConfig(base, withoutVar),
            error => {
                assert.match(error.message, new RegExp(varName));
                return true;
            },
            `expected missing ${varName} to throw`,
        );

        const blankVar = validEnv({ [varName]: '   \t\n  ' });
        assert.throws(
            () => renderDeployConfig(base, blankVar),
            error => {
                assert.match(error.message, new RegExp(varName));
                return true;
            },
            `expected blank ${varName} to throw`,
        );
    }
});

test('fail-closed rejection for all-zeros placeholder D1 UUID and non-UUID D1 ID', () => {
    const base = loadBaseConfig();
    assert.throws(
        () => renderDeployConfig(base, validEnv({ CLOUDFLARE_D1_DATABASE_ID: PLACEHOLDER_D1_ID })),
        /placeholder|CLOUDFLARE_D1_DATABASE_ID/i,
    );
    assert.throws(
        () => renderDeployConfig(base, validEnv({ CLOUDFLARE_D1_DATABASE_ID: 'not-a-valid-uuid' })),
        /CLOUDFLARE_D1_DATABASE_ID/i,
    );
});

test('fail-closed rejection for non-https or malformed ACCESS_ISSUER', () => {
    const base = loadBaseConfig();
    for (const badIssuer of [
        'http://demo.cloudflareaccess.com',
        'ftp://demo.cloudflareaccess.com',
        'demo.cloudflareaccess.com',
        'https://demo.cloudflareaccess.com/extra/path',
        'https://user:pass@demo.cloudflareaccess.com',
    ]) {
        assert.throws(
            () => renderDeployConfig(base, validEnv({ ACCESS_ISSUER: badIssuer })),
            /ACCESS_ISSUER/i,
            `expected ${badIssuer} to be rejected`,
        );
    }
});

test('fail-closed rejection for empty or malformed ALLOWED_EMAILS', () => {
    const base = loadBaseConfig();
    for (const badEmails of [', ,', 'not-an-email', 'owner@example.test, invalid']) {
        assert.throws(
            () => renderDeployConfig(base, validEnv({ ALLOWED_EMAILS: badEmails })),
            /ALLOWED_EMAILS/i,
        );
    }
});

test('fail-closed rejection when run_worker_first !== true or preview_urls !== false', () => {
    const env = validEnv();

    const noWorkerFirst = loadBaseConfig();
    noWorkerFirst.assets.run_worker_first = false;
    assert.throws(() => renderDeployConfig(noWorkerFirst, env), /run_worker_first/i);

    const missingWorkerFirst = loadBaseConfig();
    delete missingWorkerFirst.assets.run_worker_first;
    assert.throws(() => renderDeployConfig(missingWorkerFirst, env), /run_worker_first/i);

    const previewEnabled = loadBaseConfig();
    previewEnabled.preview_urls = true;
    assert.throws(() => renderDeployConfig(previewEnabled, env), /preview_urls/i);

    const missingPreview = loadBaseConfig();
    delete missingPreview.preview_urls;
    assert.throws(() => renderDeployConfig(missingPreview, env), /preview_urls/i);
});

test('CLI writes valid JSON and prints zero secret values to stdout or stderr', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mrd-deploy-config-'));
    const outPath = join(dir, 'wrangler.ci.json');
    const env = validEnv();
    const secretValues = [
        env.CLOUDFLARE_ACCOUNT_ID,
        env.CLOUDFLARE_D1_DATABASE_ID,
        'synthetic-team-9x7k.cloudflareaccess.com',
        env.ACCESS_AUDIENCE,
        'owner@example.test',
        'matt@example.test',
    ];

    try {
        const stdout = execFileSync(process.execPath, [RENDER_SCRIPT_PATH, outPath], {
            env: { PATH: process.env.PATH, ...env },
            encoding: 'utf8',
        });

        for (const secret of secretValues) {
            assert.equal(stdout.includes(secret), false, `stdout leaked secret: ${secret}`);
        }

        const written = JSON.parse(readFileSync(outPath, 'utf8'));
        assert.equal(written.name, 'matt-realty-desk-demo');
        assert.equal(written.account_id, env.CLOUDFLARE_ACCOUNT_ID);
        assert.equal(written.d1_databases[0].database_id, env.CLOUDFLARE_D1_DATABASE_ID);
        assert.equal(written.assets.run_worker_first, true);
        assert.equal(written.preview_urls, false);
        assert.equal(written.vars.ACCESS_ISSUER, 'https://synthetic-team-9x7k.cloudflareaccess.com');
        assert.equal(written.vars.ACCESS_AUDIENCE, env.ACCESS_AUDIENCE);
        assert.equal(written.vars.ALLOWED_EMAILS, 'owner@example.test,matt@example.test');
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('CLI failure output never leaks secret values', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mrd-deploy-config-fail-'));
    const outPath = join(dir, 'wrangler.ci.json');
    const env = validEnv({ ACCESS_ISSUER: 'http://leaked-issuer.cloudflareaccess.com' });
    const secretValues = [
        env.CLOUDFLARE_ACCOUNT_ID,
        env.CLOUDFLARE_D1_DATABASE_ID,
        'leaked-issuer.cloudflareaccess.com',
        env.ACCESS_AUDIENCE,
        'owner@example.test',
        'matt@example.test',
    ];

    try {
        assert.throws(
            () => execFileSync(process.execPath, [RENDER_SCRIPT_PATH, outPath], {
                env: { PATH: process.env.PATH, ...env },
                encoding: 'utf8',
                stdio: ['ignore', 'pipe', 'pipe'],
            }),
            error => {
                const combined = `${error.stdout || ''}\n${error.stderr || ''}`;
                for (const secret of secretValues) {
                    assert.equal(combined.includes(secret), false, `failure output leaked secret: ${secret}`);
                }
                assert.match(combined, /ACCESS_ISSUER/);
                return true;
            },
        );
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('parseJsonc strips line/block comments and trailing commas while preserving URLs', () => {
    const sample = `{
      // line comment
      "$schema": "https://example.test/schema.json",
      /* block comment */
      "name": "demo",
      "items": [1, 2,],
    }`;
    assert.deepEqual(parseJsonc(sample), {
        $schema: 'https://example.test/schema.json',
        name: 'demo',
        items: [1, 2],
    });
});
