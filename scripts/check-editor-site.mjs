// Is an editor session a session on ONE named website?
//
// ⚠️ THIS IS THE CROSS-TENANT CHECK. The December 2026 security pass found that
// the cookie saying "you may edit this website" did not record WHICH website,
// and was signed with a key identical on every client site — so a cookie a
// client legitimately received on their own site verified, unchanged, on every
// other client's site, inside the victim's own D1 and R2 bindings. Board task
// #13 closed it. This file is what keeps it closed.
//
// The headline assertion is one line: a cookie minted for site A must be
// REFUSED by site B. Everything else here exists because a single assertion
// can pass for the wrong reason.
//
// It needs no server, no wrangler and no network: the session module is the
// whole subject, so it is called directly.
import { mintSession, readSessionFull, readSession, readHandoff, editorKey } from '../functions/_editor-session.ts';

// Two tenants, as they are actually deployed: each has its OWN derived cookie
// key (RP_EDIT_SECRET = HMAC(RP_EDIT_ROOT, "rp-edit:v1:<slug>")) and its own
// slug.
const A = { RP_EDIT_SECRET: 'derived-for-ashford-not-a-real-key', RP_SITE: 'ashford' };
const B = { RP_EDIT_SECRET: 'derived-for-brightwood-not-a-real-key', RP_SITE: 'brightwood' };
// And the case that matters most, because it is what the fleet looked like
// before the fix and what a key-distribution mistake would recreate: two sites
// that SHARE a signing key. The site binding has to carry this on its own.
const B_SHARED = { RP_EDIT_SECRET: A.RP_EDIT_SECRET, RP_SITE: 'brightwood' };

const req = (cookie) => new Request('https://example.test/api/edit', cookie ? { headers: { cookie } } : undefined);
const cookieOf = (value) => `rp_edit=${encodeURIComponent(value)}`;

let bad = 0;
const ok = (what, pass, detail) => {
  if (pass) console.log(`    ok  ${what}`);
  else { bad += 1; console.log(`    ✖ ${what}${detail ? '  — ' + detail : ''}`); }
};

// ── 1. the break the security pass found ───────────────────────────────────
console.log('  CROSS-TENANT REPLAY — a cookie from one site must not open another');

const onA = await mintSession('Ashford Remodeling', A, 'user_abc123', false, ['blog']);
ok('site A mints a session at all', typeof onA === 'string' && onA.length > 20, String(onA));

const atHome = await readSessionFull(req(cookieOf(onA)), A);
ok('...and site A accepts its own cookie', !!atHome, 'site A refused a cookie it minted itself');
ok('...carrying the person, the role and the capabilities',
  atHome?.who === 'Ashford Remodeling' && atHome?.uid === 'user_abc123'
  && atHome?.rp === false && atHome?.caps.join(',') === 'blog',
  JSON.stringify(atHome));

// ⚠️ THE ONE THAT MATTERS.
const atStranger = await readSessionFull(req(cookieOf(onA)), B);
ok('site B REFUSES a cookie minted for site A', atStranger === null,
  `site B accepted it as ${JSON.stringify(atStranger)} — a client can edit another client's website`);

const atSharedKey = await readSessionFull(req(cookieOf(onA)), B_SHARED);
ok('...and still refuses it when both sites share one signing key', atSharedKey === null,
  'the site binding is not being checked: only the per-site key is holding the boundary');

ok('readSession refuses it too, not only readSessionFull',
  (await readSession(req(cookieOf(onA)), B)) === null && (await readSession(req(cookieOf(onA)), B_SHARED)) === null);

// The other direction, so this is a boundary and not an ordering accident.
const onB = await mintSession('Brightwood Builders', B, null, true, ['blog']);
ok('and the boundary holds the other way: site A refuses site B\'s cookie',
  (await readSessionFull(req(cookieOf(onB)), A)) === null);

// ── 2. the binding is inside the signature ─────────────────────────────────
console.log('\n  THE BINDING IS SIGNED — the holder cannot edit it into place');

// Swap the site field in the payload and keep the MAC: the MAC no longer
// matches, so this must fail. A binding kept anywhere outside the signed
// payload would let this through.
const sliced = onA.split('|');
const forgedSite = [sliced[0], 'brightwood', ...sliced.slice(2)].join('|');
ok('rewriting the site inside the payload breaks it',
  (await readSessionFull(req(cookieOf(forgedSite)), B)) === null);

// The same, with the role.
const forgedRp = [...sliced];
forgedRp[3] = '1';
ok('rewriting the role inside the payload breaks it',
  (await readSessionFull(req(cookieOf(forgedRp.join('|'))), A)) === null);

// A header naming a site must not be able to speak for the cookie.
const viaHeader = new Request('https://example.test/api/edit', {
  headers: { cookie: cookieOf(onA), 'x-rp-site': 'ashford', 'rp-site': 'ashford' },
});
ok('a header naming the site does not persuade the other site',
  (await readSessionFull(viaHeader, B)) === null);

// Truncated and lengthened MACs, and a cookie with no MAC at all.
ok('a truncated signature is refused',
  (await readSessionFull(req(cookieOf(onA.slice(0, -4))), A)) === null);
ok('a payload with no signature is refused',
  (await readSessionFull(req(cookieOf(sliced.slice(0, -1).join('|'))), A)) === null);

// Expiry still works, in the shape that now carries the site.
const expired = await mintSession('Ashford Remodeling', A);
const expParts = expired.split('|');
expParts[5] = String(Math.floor(Date.now() / 1000) - 60);
ok('an expired cookie is refused', (await readSessionFull(req(cookieOf(expParts.join('|'))), A)) === null);

// ── 3. the shape that came before, which had no site in it ─────────────────
console.log('\n  THE OLD SHAPE — unbound cookies do not verify anywhere');

// Exactly what the pre-fix code minted: who|uid|rp|caps|exp|mac, signed with
// the fleet-wide service key. There is no shape ladder to fall back through,
// because every rung of that ladder was a rung with no site on it.
const enc = new TextEncoder();
const b64url = (b) => Buffer.from(b).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
async function legacy(secret, who, rp, caps) {
  const exp = Math.floor(Date.now() / 1000) + 3600;
  const payload = `${who}||${rp ? '1' : ''}|${caps}|${exp}`;
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return `${payload}|${b64url(await crypto.subtle.sign('HMAC', key, enc.encode(payload)))}`;
}
// Signed with the SHARED service key, which is what every site held.
const old = await legacy('the-one-fleet-wide-service-key', 'Ashford Remodeling', true, 'blog');
ok('an old six-field cookie is refused on its own site',
  (await readSessionFull(req(cookieOf(old)), { RP_EDIT_SECRET: 'the-one-fleet-wide-service-key', RP_SITE: 'ashford' })) === null);
ok('...and on every other site', (await readSessionFull(req(cookieOf(old)), B)) === null);

// ── 4. fail closed ────────────────────────────────────────────────────────
console.log('\n  FAIL CLOSED — a site that cannot name itself has no editor');

ok('no RP_EDIT_SECRET: nothing mints', (await mintSession('Someone', { RP_SITE: 'ashford' })) === null);
ok('no RP_SITE: nothing mints', (await mintSession('Someone', { RP_EDIT_SECRET: A.RP_EDIT_SECRET })) === null);
ok('no bindings at all: nothing mints', (await mintSession('Someone', {})) === null);
ok('a nonsense RP_SITE mints nothing',
  (await mintSession('Someone', { RP_EDIT_SECRET: A.RP_EDIT_SECRET, RP_SITE: 'Ashford|brightwood' })) === null);

ok('no RP_EDIT_SECRET: a valid cookie reads as nobody',
  (await readSessionFull(req(cookieOf(onA)), { RP_SITE: 'ashford' })) === null);
ok('no RP_SITE: a valid cookie reads as nobody',
  (await readSessionFull(req(cookieOf(onA)), { RP_EDIT_SECRET: A.RP_EDIT_SECRET })) === null);
ok('a nonsense RP_SITE reads as nobody',
  (await readSessionFull(req(cookieOf(onA)), { RP_EDIT_SECRET: A.RP_EDIT_SECRET, RP_SITE: '' })) === null);
ok('no cookie reads as nobody', (await readSessionFull(req(null), A)) === null);

ok('editorKey agrees with all of that',
  !!editorKey(A) && editorKey({ RP_SITE: 'ashford' }) === null
  && editorKey({ RP_EDIT_SECRET: 'x' }) === null
  && editorKey({ RP_EDIT_SECRET: 'x', RP_SITE: 'NOT A SLUG' }) === null);

// ── 5. the voucher, which is the other door into a session ────────────────
console.log('\n  THE VOUCHER — a dashboard voucher for another tenant opens nothing');

const pair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
const pubB64 = Buffer.from(await crypto.subtle.exportKey('spki', pair.publicKey)).toString('base64');
async function voucher(site) {
  const body = b64url(enc.encode(JSON.stringify({
    site, who: 'Someone', uid: null, rp: true, caps: ['blog'],
    exp: Math.floor(Date.now() / 1000) + 50,
  })));
  const sig = b64url(await crypto.subtle.sign('Ed25519', pair.privateKey, enc.encode(body)));
  return `${body}.${sig}`;
}
ok('a voucher for this site is accepted', !!(await readHandoff(await voucher('ashford'), pubB64, 'ashford')));
ok('a voucher for another site is refused', (await readHandoff(await voucher('brightwood'), pubB64, 'ashford')) === null);
// ⚠️ This was finding 3: `if (expectSite && ...)` meant a deployment with no
// RP_SITE skipped the comparison and took a voucher for ANY tenant.
ok('a site with no RP_SITE refuses every voucher, correctly signed or not',
  (await readHandoff(await voucher('brightwood'), pubB64, undefined)) === null
  && (await readHandoff(await voucher('ashford'), pubB64, '')) === null);

// ── 6. a name with a pipe in it, because the payload is pipe-delimited ─────
console.log('\n  DELIMITERS — a person\'s own name cannot shift a field that carries authority');

const piped = await mintSession('Brian | O\'Hogan', A, 'user_x', false, ['blog']);
const readPiped = await readSessionFull(req(cookieOf(piped)), A);
ok('a name containing a pipe round-trips whole', readPiped?.who === 'Brian | O\'Hogan', JSON.stringify(readPiped));
ok('...and does not promote the holder to Remodeler Pilot', readPiped?.rp === false);
ok('...and does not reach another site', (await readSessionFull(req(cookieOf(piped)), B_SHARED)) === null);

console.log(bad
  ? `\n  ${bad} failure(s) — the editor session is NOT bound to one site`
  : '\n  editor session: bound to its own site, signed with its own key, closed when it cannot tell');
process.exit(bad ? 1 : 0);
