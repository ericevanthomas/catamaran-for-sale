// Asking for a build, from the site, the moment somebody publishes.
//
// ⚠️ WHAT WAS WRONG. Eric, on the December board: "Hitting Publish puts the
// post live right away. Today it waits up to five minutes. The build hook is
// unset on all five sites." Both halves were true, and the second is the cause.
// functions/api/publish.ts has always tried to ask for a build — and it had
// exactly two ways:
//
//   RP_DEPLOY_HOOK   a Cloudflare deploy hook, which CANNOT WORK on any RP
//                    project. Every one of them is DIRECT UPLOAD (the API
//                    reports `source: null` for all five), and a deploy hook
//                    only rebuilds a project Cloudflare itself builds.
//   GITHUB_TOKEN     a GitHub credential, on the Pages project.
//
// Neither was set anywhere, so `askForABuild` returned false on every publish
// on every site and the whole fleet fell through to the publisher Worker's
// five-minute cron — which then waits QUIET_SECONDS (300) of no edits on top.
// A client pressed Publish and the build had not started yet.
//
// ── why not just set GITHUB_TOKEN ─────────────────────────────────────────
// Because it would be five GitHub credentials on five Pages projects, each with
// its own expiry for somebody to forget, which is exactly the per-repository
// PAT sprawl this fleet deliberately left behind on 2026-11-11 for ONE GitHub
// App held by the publisher Workers. Spreading that credential back out to the
// public-facing surface of five client sites to save one hop is the wrong
// trade: a Pages Function is the part of this system a visitor can reach.
//
// ── what it does instead ──────────────────────────────────────────────────
// It asks this tenant's own publisher Worker, which already holds the GitHub
// App key, already knows the repository and the event type, and is already the
// thing that fires every build on this fleet. POST /build, behind
// RP_PUBLISHER_KEY — the same key its /status and /tick are behind, so a site
// that can ask for a build still cannot read, write or publish anything in that
// Worker's database. One credential holder; the site asks it.
//
// ⚠️ TWO VARS PER SITE, AND THEY ARE THE HOOK. RP_PUBLISHER_URL is committed in
// this repo's wrangler.toml, because a workers.dev hostname is not a secret and
// because `wrangler pages deploy` REPLACES a project's plain vars with what the
// config lists — a var set only in the dashboard is a var the next deploy
// deletes. RP_PUBLISHER_KEY is a Pages secret, set once per project, and
// secrets survive a deploy.
//
// ── it never throws and never fails a publish ─────────────────────────────
// The content is already published when this is called: the rows have moved and
// the client's site WILL carry them. Whether the build started a second later or
// four minutes later is the difference between this working and the cron
// picking it up, and that is not worth turning a successful publish into an
// error. It returns false, and the caller says less.

export interface BuildHookEnv {
  // This tenant's publisher Worker. Committed var + Pages secret; see above.
  RP_PUBLISHER_URL?: string;
  RP_PUBLISHER_KEY?: string;
  // Kept, in the order they are tried after the publisher, so a project that
  // IS git-connected or that holds its own GitHub credential still works.
  RP_DEPLOY_HOOK?: string;
  GITHUB_REPO?: string;
  GITHUB_EVENT_TYPE?: string;
  GITHUB_TOKEN?: string;
}

/** What happened, in enough detail for a log line and for the client's screen. */
export interface BuildAsk {
  /** Is a build of these bytes on its way? This is what the editor shows. */
  building: boolean;
  /** Which route answered, for the log. Never a credential. */
  how: 'publisher' | 'deploy-hook' | 'github' | 'none';
  /** The Worker's own sentence, or ours. Never shown to a client. */
  note: string;
}

const TIMEOUT = 15000;

/**
 * Ask for a build of this site, now.
 *
 * ⚠️ IT IS AWAITED, not fired into waitUntil, and that is deliberate: the
 * answer is what the editor tells the client. "Live in about a minute" and "we
 * will put it on your site for you" are different sentences and the client is
 * entitled to the true one, which means knowing whether the build actually
 * started before the response goes back. The publisher's /build does no
 * judgement work precisely so that this costs about a second.
 */
export async function askForABuild(env: BuildHookEnv): Promise<BuildAsk> {
  const base = (env.RP_PUBLISHER_URL || '').replace(/\/+$/, '');
  if (base && env.RP_PUBLISHER_KEY) {
    try {
      const r = await fetch(`${base}/build`, {
        method: 'POST',
        headers: { 'x-rp-publisher-key': env.RP_PUBLISHER_KEY, accept: 'application/json' },
        signal: AbortSignal.timeout(TIMEOUT),
      });
      // ⚠️ 404 IS WHAT A WRONG KEY LOOKS LIKE. The publisher answers every
      // unauthenticated request with a bare 404 on purpose, so it gives nothing
      // away about which half was wrong — which means a 404 here is "the key is
      // wrong, or this Worker has not been deployed with /build yet", and not
      // "no such route". Worth saying in the note, because the two are a
      // one-line fix and look identical from the client's side.
      if (r.status === 404) {
        return { building: false, how: 'publisher', note: 'the publisher answered 404: RP_PUBLISHER_KEY is wrong, or that Worker predates /build' };
      }
      const d = (await r.json().catch(() => ({}))) as { building?: unknown; note?: unknown };
      return {
        building: d.building === true,
        how: 'publisher',
        note: typeof d.note === 'string' ? d.note : `the publisher answered ${r.status}`,
      };
    } catch (e) {
      return { building: false, how: 'publisher', note: `the publisher could not be reached: ${String(e).slice(0, 120)}` };
    }
  }

  // A project Cloudflare itself builds. No RP project is one; kept because the
  // next tenant might be, and because deleting it would make this file look
  // like the only way a build can be asked for.
  if (env.RP_DEPLOY_HOOK) {
    try {
      const r = await fetch(env.RP_DEPLOY_HOOK, { method: 'POST', signal: AbortSignal.timeout(TIMEOUT) });
      return { building: r.ok, how: 'deploy-hook', note: `the deploy hook answered ${r.status}` };
    } catch (e) {
      return { building: false, how: 'deploy-hook', note: `the deploy hook could not be reached: ${String(e).slice(0, 120)}` };
    }
  }

  // A site holding its own GitHub credential. Nothing on this fleet does, and
  // nothing should; see the note above.
  if (env.GITHUB_REPO && env.GITHUB_TOKEN) {
    try {
      const r = await fetch(`https://api.github.com/repos/${env.GITHUB_REPO}/dispatches`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${env.GITHUB_TOKEN}`,
          accept: 'application/vnd.github+json',
          'x-github-api-version': '2022-11-28',
          'content-type': 'application/json',
          'user-agent': 'rp-publish/1',   // GitHub rejects a request without one
        },
        body: JSON.stringify({
          event_type: env.GITHUB_EVENT_TYPE || 'publish',
          client_payload: { asked_at: new Date().toISOString(), by: 'publish-button' },
        }),
        signal: AbortSignal.timeout(20000),
      });
      return { building: r.status === 204, how: 'github', note: `GitHub answered ${r.status}` };
    } catch (e) {
      return { building: false, how: 'github', note: `GitHub could not be reached: ${String(e).slice(0, 120)}` };
    }
  }

  // ⚠️ AND SAY SO. This is the state all five sites were in, silently, and the
  // only reason it went unnoticed for a month is that nothing wrote it down:
  // the publish succeeded, the content moved, and `building: false` reads
  // exactly like a site whose publisher is in shadow mode.
  return {
    building: false,
    how: 'none',
    note: 'no build hook is configured on this site — RP_PUBLISHER_URL and RP_PUBLISHER_KEY are unset, '
      + 'so this publish waits for the publisher Worker\'s five-minute cron',
  };
}
