// Who is allowed to edit this site.
//
// Eventually this is Clerk: a magic link once per device, a passkey after that
// (the 2026-07-13 spec). Until the editing flow itself is proven there is no
// point standing up an identity provider in front of a door that does not open
// yet, so the gate is a signed cookie this project mints for itself.
//
// It is a real gate, not a placeholder that waves everyone through: the cookie
// is an HMAC over its own expiry, so it cannot be forged or extended by the
// browser holding it, and every write re-checks it.
//
// ── ⚠️ THE COOKIE NAMES ITS SITE, AND THE KEY IS THIS SITE'S ALONE ──────────
// Rewritten 2026-12-03, board task #13, closing the one cross-tenant hole the
// December security pass found.
//
// Until today the signed payload was `who|uid|rp|caps|exp` — no site anywhere
// in it — and the signing secret was `RP_SERVICE_KEY`, which is necessarily
// the SAME VALUE on every client site (each site presents it to the dashboard
// as `x-rp-service-key`, and the dashboard compares it against one single
// value). Two consequences, both real:
//
//   1. A cookie a client legitimately received on their own site verified,
//      unchanged, on every other client's site — and `env.DB` and `env.MEDIA`
//      there are the VICTIM'S bindings, so the holder was writing content,
//      publishing, uploading and reading drafts inside another tenant's own
//      database and bucket. That is a complete defeat of the one-D1-and-one-R2
//      -per-client isolation law for site content.
//   2. One secret was doing three jobs: the dashboard's cross-tenant master
//      key, a secret on every client project, and the editor cookie's signing
//      key. A compromise of any one client's Pages environment escalated to
//      the whole fleet.
//
// Both are closed here, with two independent barriers, either of which alone
// would stop the replay:
//
//   • THE SITE IS INSIDE THE SIGNATURE. The payload is now
//     `v1|site|uid|rp|caps|exp|who`, and `readSessionFull` refuses a cookie
//     whose `site` is not this deployment's `RP_SITE`. The binding is in the
//     MAC'd payload, never a header and never anything the browser supplies.
//   • THE KEY IS PER SITE. `RP_EDIT_SECRET`, a Pages secret unique to this
//     project, signs and verifies the cookie. `RP_SERVICE_KEY` no longer
//     touches it. So a cookie from another site fails the MAC as well as the
//     site check.
//
// `RP_EDIT_SECRET` is DERIVED, not invented per site, so there is no registry
// of N secrets to keep:
//
//     RP_EDIT_SECRET = base64url(HMAC-SHA256(RP_EDIT_ROOT, "rp-edit:v1:<slug>"))
//
// `RP_EDIT_ROOT` lives in exactly one place — `~/.claude/credentials/
// rp-edit-root.txt` — and is NEVER deployed to a client project; only the
// derived value is. So holding one client's whole environment still yields
// nothing about any other client's key. `scripts/derive-edit-secret.mjs`
// prints a slug's value, so any site's key can be recomputed on demand rather
// than stored. Rotation: `--gen 2` changes the label to
// "rp-edit:v1:<slug>:g2", which re-mints that one site's key (and signs its
// clients out once); rotating the root re-keys the whole fleet the same way.
//
// ⚠️ FAIL CLOSED. No `RP_EDIT_SECRET`, no `RP_SITE`, or an `RP_SITE` that is
// not a plain slug, and every read AND every mint refuses. A deployment that
// is missing either one has no editor at all, which is the correct outcome:
// the alternative — falling back to the shared key, or skipping the site
// comparison — is exactly the hole this replaced. `scripts/check-tenants.mjs`
// makes both a launch blocker so the refusal is never a surprise.

export interface EditorEnv {
  DB: D1Database;
  /**
   * ⚠️ NOT the editor cookie's key any more. This is the outbound credential
   * for calls to the dashboard (`x-rp-service-key`) and the machine lane on
   * /api/edit-session. It is the same value on every client site, which is
   * why it must never sign anything site-specific again.
   */
  RP_SERVICE_KEY?: string;
  /**
   * This site's own editor-cookie key, derived from RP_EDIT_ROOT and this
   * slug. Unique per project; without it there is no editor session.
   */
  RP_EDIT_SECRET?: string;
  /** This deployment's tenant slug. The cookie is bound to it. */
  RP_SITE?: string;
  /** The dashboard's public signing key, for vouchers it issues. */
  RP_EDITOR_VERIFY_KEY?: string;
  /** Where to send someone who needs to sign in. */
  RP_DASH?: string;
}

/** Just the two bindings the session needs, so any caller's Env satisfies it. */
export interface SessionEnv {
  RP_EDIT_SECRET?: string;
  RP_SITE?: string;
}

// A tenant slug, same shape the dashboard's fail-closed site map enforces. It
// deliberately excludes `|`, the payload delimiter.
const OK_SITE = /^[a-z0-9-]{1,40}$/;

/**
 * This deployment's signing key and site, or null when either is missing or
 * malformed. Every mint and every read goes through here, so there is exactly
 * one place that decides whether this site can have editor sessions at all —
 * and it says no by default.
 */
export function editorKey(env: SessionEnv): { secret: string; site: string } | null {
  const secret = env.RP_EDIT_SECRET;
  const site = env.RP_SITE;
  if (!secret || !site || !OK_SITE.test(site)) return null;
  return { secret, site };
}

const COOKIE = 'rp_edit';
// Thirty days, renewed every time it is used.
//
// A working day was the wrong length: it expired overnight, so every session
// began with a sign-in and the editor felt like a thing you had to get into
// rather than a thing that was there. Sliding renewal means an active client's
// cookie is never more than a few days from their last visit (Eric,
// 2026-09-29).
const LIFETIME_S = 60 * 60 * 24 * 30;

// And a year of "this browser has edited this site before". It is a FLAG, not
// a credential: forging it loads the editor, which asks the API, is refused
// and removes itself. What it buys is the R button being there at the moment
// someone looks at their own site and wants to change something — which is
// the moment the editor has to exist, and the one a link from us cannot reach.
export const DEVICE_S = 60 * 60 * 24 * 365;

const enc = new TextEncoder();
const b64url = (buf: ArrayBuffer) =>
  btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

async function sign(payload: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64url(await crypto.subtle.sign('HMAC', key, enc.encode(payload)));
}

// ── what this TENANT can do, as opposed to who is signed in ────────────────
// A capability is a feature the client's own account has, decided once in the
// dashboard's client registry and carried inside the signed voucher. It is not
// a role: `rp` says whose session this is, and a capability says what this
// WEBSITE has been sold.
//
// The first one is `blog`. Until 2026-11-11 the composer's "Write a new post"
// row was gated on `rp`, with a flag in its own comments saying that was the
// wrong axis — a client either has a blog or does not, and that has nothing to
// do with whether Remodeler Pilot is the one looking at the screen. Keeping it
// in the voucher means one place decides, signed and central, and turning a
// blog on rebuilds nothing on the client's site (Eric, 2026-11-11: "this is a
// toggle in our database, not any sort of variation that ships and deploys
// with the client's own content").
//
// Names are lowercase words joined by commas, because they travel inside a
// pipe-delimited HMAC payload and a JSON blob in a cookie would be a second
// encoding to get wrong.
const OK_CAP = /^[a-z][a-z0-9-]{0,23}$/;
const capList = (caps?: string[] | null) =>
  (caps || []).filter((c) => OK_CAP.test(c)).sort().join(',');

// The payload shape, written into the payload itself rather than inferred from
// the field count. Counting fields was how the old cookie decided which shape
// it was looking at, which meant a pipe inside `who` could in principle make a
// cookie re-read as a different shape — including one where the role field
// landed on a chosen value. A literal version tag ends that question, and
// `who` moved to the END so that a pipe inside a person's name cannot shift
// any field that carries authority.
const SHAPE = 'v1';

// The Clerk id, which sits BEFORE the authority fields and so must not be able
// to shift them. Anything that is not this shape is carried as no uid at all.
const OK_UID = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * The cookie value for a session on THIS site that expires `LIFETIME_S` from
 * now, or null when this deployment has no editor key or no site.
 */
export async function mintSession(
  who: string,
  env: SessionEnv,
  uid?: string | null,
  rp?: boolean,
  caps?: string[] | null,
): Promise<string | null> {
  const k = editorKey(env);
  if (!k) return null;
  const exp = Math.floor(Date.now() / 1000) + LIFETIME_S;
  // v1|site|uid|rp|caps|exp|who.
  //
  // `site` is FIRST after the tag and it is the whole point of this shape: a
  // session is a session on one named website, and nothing downstream has to
  // remember to check that, because `readSessionFull` cannot return without
  // comparing it to this deployment's own RP_SITE.
  //
  // The uid is the Clerk id of the person the dashboard vouched for, carried so
  // a chat started here belongs to THEM and shows up in their own dashboard
  // chat (Eric 2026-10-05). Empty for an admin demoing.
  //
  // `rp` is the ROLE: it says this session belongs to Remodeler Pilot rather
  // than to the client who owns the site. It is inside the HMAC, so a browser
  // cannot grant it to itself by editing a cookie. Before 2026-10-13 the only
  // thing distinguishing the two was the display NAME the dashboard happened to
  // write, and nothing was checking it -- so any signed-in client could approve
  // their own mappings and unlock every field we had mapped but not yet signed
  // off.
  //
  // `caps` is this TENANT'S feature list, inside the HMAC for the same reason
  // `rp` is: a browser must not be able to grant itself a feature by editing a
  // cookie.
  const safeUid = uid && OK_UID.test(uid) ? uid : '';
  const payload = `${SHAPE}|${k.site}|${safeUid}|${rp ? '1' : ''}|${capList(caps)}|${exp}|${who}`;
  return `${payload}|${await sign(payload, k.secret)}`;
}

/** The signed-in editor's name, or null. Constant-time on the signature. */
export async function readSession(request: Request, env: SessionEnv): Promise<string | null> {
  const full = await readSessionFull(request, env);
  return full ? full.who : null;
}

/**
 * The same check, returning the person as well as their name.
 *
 * ⚠️ THIS IS THE TENANT BOUNDARY FOR SITE CONTENT. A cookie minted for another
 * site is refused here, twice over: it was signed with that site's key, and the
 * site named inside its own signed payload is not this one. Every editor route
 * in this project — read, write, publish, upload, draft preview — comes through
 * this function, so there is one place to get it right and no route can opt out.
 *
 * Cookies minted before 2026-12-03 carried no site and were signed with the
 * fleet-wide service key. They do not verify here and are not meant to: there
 * is no shape ladder to fall back through, because every rung of it was a rung
 * where one client's cookie opened another client's site. A holder of one is
 * signed out and re-mints through the dashboard's voucher on the next request.
 */
export async function readSessionFull(
  request: Request,
  env: SessionEnv,
): Promise<{ who: string; uid: string | null; rp: boolean; caps: string[] } | null> {
  const k = editorKey(env);
  if (!k) return null;
  const raw = (request.headers.get('cookie') || '')
    .split(';').map((c) => c.trim()).find((c) => c.startsWith(`${COOKIE}=`));
  if (!raw) return null;
  const value = decodeURIComponent(raw.slice(COOKIE.length + 1));
  // The MAC is everything after the last delimiter, so `who` — which is last
  // in the payload and is the one field a person's own name reaches — can
  // contain a pipe without changing how anything else is read.
  const cut = value.lastIndexOf('|');
  if (cut < 1) return null;
  const payload = value.slice(0, cut);
  const mac = value.slice(cut + 1);

  // Verify FIRST. Nothing in the payload means anything until the MAC says
  // this site minted it.
  const want = await sign(payload, k.secret);
  if (want.length !== mac.length) return null;
  let diff = 0;
  for (let i = 0; i < want.length; i += 1) diff |= want.charCodeAt(i) ^ mac.charCodeAt(i);
  if (diff !== 0) return null;

  const parts = payload.split('|');
  if (parts.length < 7 || parts[0] !== SHAPE) return null;
  const [, site, uid, rp, caps, exp] = parts;
  const who = parts.slice(6).join('|');

  // ⚠️ THE SITE CHECK. A correctly signed cookie for another tenant stops here.
  // It is a comparison against this deployment's own binding, not against
  // anything the request supplied.
  if (site !== k.site) return null;

  if (!/^\d+$/.test(exp) || Number(exp) * 1000 < Date.now()) return null;
  return {
    who,
    uid: uid || null,
    rp: rp === '1',
    caps: caps ? caps.split(',').filter((c) => OK_CAP.test(c)) : [],
  };
}

export const sessionCookie = (value: string) =>
  `${COOKIE}=${encodeURIComponent(value)}; Path=/; Max-Age=${LIFETIME_S}; HttpOnly; Secure; SameSite=Lax`;

export const clearCookie = () => `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`;

// ── coming in from the dashboard ─────────────────────────────────────────────
// The dashboard already knows who you are: Clerk, an org that maps to a site,
// and `rp_admin` for the operator who may edit any of them. Rather than stand a
// second identity system in front of the editor, the dash vouches for you once
// and this site mints its own short session from that.
//
// The voucher is signed with a key only the dashboard holds; every client site
// carries the PUBLIC half, so a site can check a voucher and cannot forge one
// for itself or for anyone else. It is good for a minute, names the site it is
// for, and is spent on arrival (Eric, 2026-09-29).
const HANDOFF_S = 60;

const b64toBytes = (s: string) =>
  Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

export interface Handoff { site: string; who: string; uid?: string | null; rp?: boolean; caps?: string[]; exp: number }

export async function readHandoff(token: string, publicKeyB64?: string, expectSite?: string): Promise<{ who: string; uid: string | null; rp: boolean; caps: string[] } | null> {
  if (!token || !publicKeyB64) return null;
  const [body, sig] = token.split('.');
  if (!body || !sig) return null;
  try {
    const key = await crypto.subtle.importKey('spki', b64toBytes(publicKeyB64), { name: 'Ed25519' }, false, ['verify']);
    const ok = await crypto.subtle.verify('Ed25519', key, b64toBytes(sig), enc.encode(body));
    if (!ok) return null;
    const claim = JSON.parse(new TextDecoder().decode(b64toBytes(body))) as Handoff;
    // A voucher for another site is not a voucher for this one, however
    // correctly it is signed.
    //
    // ⚠️ And a site that does not know its own name cannot answer the question,
    // so it refuses. Until 2026-12-03 this read `if (expectSite && ...)`: a
    // deployment with no RP_SITE skipped the comparison entirely and a
    // correctly-signed voucher minted for ANY tenant opened a full editing
    // session on it. It failed silently, in the permissive direction. The guard
    // against that was a provisioning script somebody had to remember to run;
    // now it is a line that says no.
    if (!expectSite || !OK_SITE.test(expectSite)) return null;
    if (claim.site !== expectSite) return null;
    if (!claim.exp || claim.exp * 1000 < Date.now()) return null;
    if (claim.exp * 1000 > Date.now() + (HANDOFF_S + 30) * 1000) return null;   // nonsense future
    // The caller wants the uid and the role as well. `rp` comes from the
    // dashboard's own `grant.admin`, inside a claim signed with a key only the
    // dashboard holds -- a client site can check this and can never write one.
    // `caps` is this TENANT'S feature list, read from the client registry at
    // mint time. A voucher that predates capabilities carries none, which reads
    // as a site with no blog — the safe direction, and the one a single
    // dashboard deploy corrects for every client at once.
    return {
      who: claim.who || 'Someone at Remodeler Pilot',
      uid: claim.uid || null,
      rp: claim.rp === true,
      caps: Array.isArray(claim.caps) ? claim.caps.filter((c) => typeof c === 'string' && OK_CAP.test(c)) : [],
    };
  } catch {
    return null;
  }
}
