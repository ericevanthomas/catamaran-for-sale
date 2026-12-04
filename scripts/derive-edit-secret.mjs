// One tenant's editor-cookie key, derived rather than invented.
//
//   npm run edit-secret -- <slug>              the current key
//   npm run edit-secret -- <slug> --gen 2      the next one, for a rotation
//   npm run edit-secret -- <slug> --put        derive and set the Pages secret
//   npm run edit-secret -- <slug> --put --project rp-test-site
//
// ⚠️ THE SLUG IS THE TENANT, THE PROJECT IS WHERE IT IS HOSTED, and they are
// not always the same word. The key is derived from the SLUG, which must equal
// that deployment's RP_SITE, because that is what the cookie is bound to.
// `--put` assumes the Pages project is `rp-<slug>`, which is the provisioning
// convention — pass `--project` when it is not. The kit's own test deployment
// is the standing example: RP_SITE = "fourlakes", project `rp-test-site`.
//
// ── why derived ───────────────────────────────────────────────────────────────
// `RP_EDIT_SECRET` is what signs and verifies a site's `rp_edit` cookie
// (functions/_editor-session.ts). It has to be DIFFERENT on every client site:
// before board task #13 the cookie was signed with `RP_SERVICE_KEY`, which is
// necessarily the same value everywhere, and so one client's cookie opened
// every other client's editor.
//
// The obvious way to get N different keys is to mint N random ones, which means
// a registry of N secrets to store, back up and not lose. This derives them
// from a single root instead:
//
//     RP_EDIT_SECRET = base64url(HMAC-SHA256(RP_EDIT_ROOT, "rp-edit:v1:<slug>"))
//
// So there is exactly one secret to keep — ~/.claude/credentials/rp-edit-root.txt
// — and any site's key is recomputable on demand, by this script, from that one
// file. Nothing has to remember a value.
//
// ⚠️ THE ROOT NEVER REACHES A CLIENT PROJECT. Only the derived value is
// deployed. Reading one client's whole Pages environment therefore says nothing
// about any other client's key, which is the property `RP_SERVICE_KEY` did not
// have and is the reason the editor cookie no longer uses it.
//
// ── rotation ─────────────────────────────────────────────────────────────────
// One site: `--gen 2` changes the label to "rp-edit:v1:<slug>:g2", a different
// key. Put it, redeploy that site, and everyone editing it signs in again —
// one redirect through the dashboard, which they will not notice.
// The whole fleet: write a new root, then re-derive and re-put every tenant and
// redeploy each one. Nothing needs the old root afterwards; there is no key
// history to carry, because a stale cookie is simply refused.
// Either way, record the generation beside the tenant in registry/tenants.json
// if it is ever anything but 1, because nothing else remembers it.
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

const ROOT_FILE = join(homedir(), '.claude', 'credentials', 'rp-edit-root.txt');
const LABEL_V = 'rp-edit:v1';
const WRANGLER = 'wrangler@4.132.0';

const argv = process.argv.slice(2);
const slug = argv.find((a) => !a.startsWith('-'));
const gen = Number(argv[argv.indexOf('--gen') + 1]) || 1;
const put = argv.includes('--put');
const projectArg = argv.includes('--project') ? argv[argv.indexOf('--project') + 1] : null;

if (!slug || !/^[a-z0-9-]{1,40}$/.test(slug)) {
  console.error(`
  Which tenant? A slug, lowercase, the same one as RP_SITE.

    npm run edit-secret -- fourlakes
    npm run edit-secret -- fourlakes --put
    npm run edit-secret -- fourlakes --gen 2 --put
`);
  process.exit(2);
}

let root;
try {
  root = readFileSync(ROOT_FILE, 'utf8').trim();
} catch {
  console.error(`
  No ${ROOT_FILE}.

  This is the one secret the whole editor-session scheme rests on, and it lives
  in exactly one place. Create it once, and never put it on a Pages project:

    openssl rand -hex 48 > ${ROOT_FILE}
    chmod 600 ${ROOT_FILE}

  ⚠️ If it already existed and has been lost, every client site has to be
  re-keyed with a new root — see "rotation" at the top of this file. Nothing
  breaks silently: a site whose RP_EDIT_SECRET no longer matches simply has no
  editor, loudly, from the first sign-in attempt.
`);
  process.exit(2);
}
if (root.length < 32) {
  console.error(`  ${ROOT_FILE} is only ${root.length} characters. Expected a 96-character hex string from openssl rand -hex 48.`);
  process.exit(2);
}

const label = gen > 1 ? `${LABEL_V}:${slug}:g${gen}` : `${LABEL_V}:${slug}`;
const secret = createHmac('sha256', root).update(label).digest('base64url');
const project = projectArg || `rp-${slug}`;

if (!put) {
  console.log(`
  tenant      ${slug}        (this deployment's RP_SITE, and what the cookie is bound to)
  project     ${project}${projectArg ? '' : '        (the convention; pass --project when it differs)'}
  label       ${label}
  generation  ${gen}

  RP_EDIT_SECRET for ${project}:

${secret}

  Set it, then DEPLOY — a Pages secret is snapshotted into each deployment, so
  a put on its own changes nothing a request can see:

    npm run edit-secret -- ${slug}${gen > 1 ? ` --gen ${gen}` : ''} --put${projectArg ? ` --project ${project}` : ''}
    npx wrangler@4.132.0 pages deploy dist --project-name ${project}
`);
  process.exit(0);
}

console.log(`  putting RP_EDIT_SECRET on ${project} (${label})`);
try {
  execFileSync('npx', [WRANGLER, 'pages', 'secret', 'put', 'RP_EDIT_SECRET', '--project-name', project],
    { input: `${secret}\n`, stdio: ['pipe', 'inherit', 'inherit'] });
} catch (e) {
  console.error(`  ✖ wrangler refused: ${String(e.message || e).slice(0, 200)}`);
  console.error(`    If the project is not called ${project}, pass --project <name>.`);
  process.exit(1);
}
console.log(`
  ⚠️ NOT LIVE YET. Deploy ${project}, then prove it:

    npx wrangler@4.132.0 pages deploy dist --project-name ${project}
    npm run check:tenants -- ${slug}
`);
