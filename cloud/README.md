# Hosted CRM demo

The first hosted release contains invented records only. The HP runtime remains
available. Application runtime code has no package dependencies; deployment uses
the official Wrangler CLI, tested with version 4.145.0.

## Tests and preview

```powershell
node --test cloud/tests/*.test.mjs
node cloud/tests/local-preview.mjs
```

The preview is a loopback-only Node/SQLite test harness at port 5052. It emulates
the Access edge with a freshly signed synthetic identity and signing-key response.
It is never part of the deployed Worker dependency graph. It is not a remotely
usable deployment or proof of a real Cloudflare login. The actual worker.mjs has
no authentication bypass and denies requests while configuration is incomplete.

## Release setup

1. Publish/review the branch and promote its exact revision in the Vault. Run
   project-work guard --release from a clean checkout at the approved revision.
2. Authenticate Wrangler using account/user read and Workers/D1 edit scopes. On
   Windows use --use-keyring so OAuth credentials stay in the OS credential store.
   Any browser authorization or Access permission change needs the owner's action.
3. Create a dedicated D1 database named matt-realty-desk-demo in the verified
   account. Never select the AisleScore database. Apply migrations, then demo.sql
   once. Verify counts: two contacts, one task, one activity and one draft.
4. Copy wrangler.jsonc to the ignored wrangler.deploy.json and set the account ID,
   actual D1 ID, ACCESS_ISSUER (the team https://...cloudflareaccess.com URL), the
   Access application's ACCESS_AUDIENCE, and ALLOWED_EMAILS (exact owner and Matt
   addresses). Never commit this account-specific file or credentials. Empty
   values fail closed. ASSETS run_worker_first must remain true.
5. Create an Access application covering the entire Worker and API, restricted
   to those exact email addresses. Configure an available sign-in method suitable
   for Matt. No Everyone, Bypass, public preview, or account-wide Protect All
   Workers changes. Other applications must remain unchanged.
6. Deploy with Wrangler using the ignored configuration. Verify anonymous assets,
   API, CSV and snapshot routes are denied; validate the allowed browser login;
   create/edit an invented contact and reminder; save a draft; download a full
   snapshot and restore it into a separate database. Do not call hosting complete
   until these live checks pass. Record the URL and deployed revision afterward.

```powershell
npm exec --yes --package=wrangler@4.145.0 -- wrangler d1 create matt-realty-desk-demo
npm exec --yes --package=wrangler@4.145.0 -- wrangler d1 migrations apply matt-realty-desk-demo --remote --config cloud/wrangler.deploy.json
npm exec --yes --package=wrangler@4.145.0 -- wrangler d1 execute matt-realty-desk-demo --remote --file cloud/demo.sql --config cloud/wrangler.deploy.json
npm exec --yes --package=wrangler@4.145.0 -- wrangler deploy --config cloud/wrangler.deploy.json
```

## GitHub Actions auto-deploy

Production deploys run automatically from `.github/workflows/deploy-cloudflare.yml`
on every push to `main` (for example, when an approved PR is merged). Pull
requests run only the secret-free verification workflow in
`.github/workflows/ci.yml` (`node --test cloud/tests/*.test.mjs`,
`python3 -m unittest discover -s tests`, and `node --check` on `cloud/**/*.mjs`
and `static/*.js`) and never access deploy secrets.

On `push` to `main` or manual `workflow_dispatch`, `deploy-cloudflare.yml` runs
with `permissions: { contents: read }` and serialized concurrency
(`cloudflare-deploy-main`, `cancel-in-progress: false`):

1. `verify` runs the full Node test suite, Python test suite, and syntax checks.
2. `deploy` (gated by `needs: verify`) checks that all 6 required secrets are
   present, renders the gitignored temporary config `cloud/wrangler.ci.json` via
   `node cloud/scripts/render-deploy-config.mjs cloud/wrangler.ci.json` (failing
   closed on empty/placeholder values, non-HTTPS `ACCESS_ISSUER`,
   `assets.run_worker_first !== true`, or `preview_urls !== false`), applies D1
   migrations remotely, deploys the Worker and static assets with
   `wrangler@4.145.0`, always removes `cloud/wrangler.ci.json` (`if: always()`),
   and runs an anonymous Access smoke check asserting HTTP `302` redirects to
   `ACCESS_ISSUER` (never `200`) for `/`, `/api/desk`, `/api/contacts`, and
   `/api/export/contacts.csv`.

Because this repository is public, workflows never print secret values, emails,
account/database IDs, or Access redirect URLs to logs and never upload D1
exports or contact data as artifacts.

### Required GitHub repository secrets

Configure all 6 secrets under **Settings -> Secrets and variables -> Actions**:

- `CLOUDFLARE_API_TOKEN` — scoped Cloudflare API token (see scopes below).
- `CLOUDFLARE_ACCOUNT_ID` — target Cloudflare account ID.
- `CLOUDFLARE_D1_DATABASE_ID` — production D1 database UUID for `matt-realty-desk-demo` (never the all-zeros placeholder).
- `ACCESS_ISSUER` — Cloudflare Access team URL (`https://<team>.cloudflareaccess.com`).
- `ACCESS_AUDIENCE` — Cloudflare Access application audience (AUD) tag.
- `ALLOWED_EMAILS` — comma-separated allowlisted email addresses.

### Required Cloudflare API token scopes

Create a dedicated least-privilege API token scoped to the target account with:

- `Workers Scripts: Edit`
- `D1: Edit`
- `Account Settings: Read`

### Manual deployment (`workflow_dispatch`)

To re-run migrations, deploy, and run the Access smoke check on demand without a
new commit, open **Actions -> Deploy Cloudflare Worker -> Run workflow** on the
`main` branch (`workflow_dispatch`).

## Recovery and limitations

The authenticated Back up action downloads schema-versioned JSON including all
contacts (including archived), reminders (including completed), activity and
campaign drafts. Preserve that file privately outside the hosting account.
CSV exports cover contacts only. D1 Time Travel adds provider-side point-in-time
recovery, but does not replace off-provider copies. No automatic daily/weekly
export or Dropbox sync is installed by this release.

For recovery, create a separate empty D1 database with the same migration, insert
the snapshot's contacts, tasks, activities and campaigns in that order using
allowlisted schema columns and parameterized statements, then verify every row,
table count and foreign-key check before switching the binding. The tests exercise
this restore against a separate SQLite database. Restore never overwrites the
active database. Do not put snapshots or SQL containing contacts into Git.

Imports are transactional JSON chunks bounded by record count and encoded bytes.
Identical imported fields are skipped; shared details remain separate; modified
reimports may create additional records. Secondary contact values stay in Notes
in this compatibility release. Imported consent remains Not asked. Embedded NUL
and oversized fields are rejected before writes to avoid truncation.

Local AI and voice remain unavailable in the hosted runtime. The hosted writing
assistant uses the native Cloudflare AI binding after migration0002. Campaigns remain drafts; no email, text or social post is sent. Preview URLs
are disabled and requests to any enabled route still pass the Worker JWT gate.
JWKS fetches share an in-flight request and use a 30-second refresh cooldown;
signing-key rotation can cause a short fail-closed delay during that interval.

## Hosted writing assistant

The reviewed assistant design is in `docs/hosted-assistant.md`. Apply migration
0002 before enabling the AI binding. It stores daily attempt counts only; core
business snapshot format remains unchanged. Recovery must apply all migrations
before enabling the assistant. The100-attempt shared daily cap is separate from
Cloudflare's account usage allowance. No model tool can send or modify records.

`PREVIEW_PORT=5055 PREVIEW_ASSISTANT=1 node cloud/tests/local-preview.mjs` enables
an explicitly synthetic local answer fixture for UI testing only. It is not proof
of model quality. The optional evaluation scripts send invented task cases through
a loopback Wrangler probe; keep its account-specific `.local.json` untracked.
