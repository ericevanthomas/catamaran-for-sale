// Two people, one post, and only one of them finding out.
//
// ⚠️ WHY THIS FILE EXISTS. Until 2026-12-04 /api/post took whatever arrived and
// wrote it: last save won, silently, with no warning to either person. Eric's
// own words for it — "Last save wins today, with no warning to either person" —
// and it has already cost work on electromagneticweb, where the note in memory
// reads "an open tab overwrites Claude's write — reload before typing". A
// workaround in a notebook is not a guard.
//
// The composer had something in front of it that LOOKED like a guard and was
// not: public/rp-edit.js checkFresh() read the row, compared `touched_at`, and
// then sent the PUT. That is a check followed by a write with a round trip in
// between, so the other tab's save lands in the gap and is overwritten anyway —
// and it only ran before an explicit Update on a post marked published. A
// second tab autosaving a draft every two seconds went through it entirely.
//
// The only place this can be decided is where the row is read and written in
// the same request, which is the endpoint. This is that rule, on its own, so it
// can be tested under plain Node (scripts/check-conflict.mjs) exactly as it
// ships — and so the five copies of /api/post across the fleet share one
// definition instead of five.
//
// ── what the version IS ────────────────────────────────────────────────────
// `touched_at`, the column migrations/0023_posts.sql already keeps for "when
// this row was last written", set on every write by the endpoint itself. No new
// column, no migration, nothing to apply to five live tenant databases. It is
// an ISO instant written by the server, so a browser cannot mint one that
// matches by guessing, and it moves on EVERY write — including a status flip
// and a trash — which is what makes it a revision marker and not a content
// hash.
//
// ── the losing tab is TOLD ─────────────────────────────────────────────────
// A refusal here is not an error message about a system. It says who saved,
// that nothing of theirs was written over, and that the words on the screen are
// still there — because the one thing an editor must never do is quietly win an
// argument between two people about somebody's writing. The sentences are in
// this file rather than in the browser so that a client site running an older
// editor still gets a sentence a person can act on.

/** Anything the posts table can hand back that carries a version. */
export interface Versioned {
  touched_at?: string | null;
  touched_by?: string | null;
}

/** The body of the 409, when there is one. */
export interface Conflict {
  error: string;
  conflict: {
    touched_at: string | null;
    touched_by: string | null;
    base: string | null;
  };
}

/**
 * May this write go in?
 *
 * `base` is the `touched_at` the browser loaded the record at and sends back
 * with the save. `row` is the record as it is RIGHT NOW, read in the same
 * request that is about to write it.
 *
 * Returns null when the write may proceed, or the 409 body when it may not.
 *
 * ⚠️ A MISSING `base` IS A CONFLICT, not a pass. A save that cannot say which
 * version it is changing is exactly the unversioned write this guard exists to
 * stop, and letting it through "because it might be an older client" would
 * leave every site one stale tab away from the bug. The sentence for it says to
 * reopen the post, which is the one thing that fixes it, and the client's words
 * are kept in this browser either way (the composer's snapshot).
 *
 * ⚠️ AND THERE IS NO `force`. The way past a conflict is to read what the other
 * person wrote and save again from it: the composer offers "Keep mine and
 * publish over theirs", which re-reads the row, stands on ITS version and saves
 * — so overwriting is a deliberate act against a version somebody looked at,
 * not a flag that skips the check. A third save landing in between puts the
 * banner back up, which is correct.
 */
export function versionGate(base: unknown, row: Versioned | null | undefined): Conflict | null {
  if (!row) return null;                       // nothing to stand on yet
  const held = row.touched_at == null ? '' : String(row.touched_at);
  const want = base == null ? '' : String(base).trim();
  if (want && want === held) return null;

  const who = row.touched_by ? ` (${row.touched_by})` : '';
  const error = want
    ? `Somebody else saved this post while you had it open${who}. `
      + 'Nothing of theirs has been written over, and your words are still on your screen.'
    : 'This post has to be opened again before it can be saved, because this page '
      + 'cannot say which version of it you are changing. Your words are still on your screen.';

  return { error, conflict: { touched_at: row.touched_at ?? null, touched_by: row.touched_by ?? null, base: want || null } };
}
