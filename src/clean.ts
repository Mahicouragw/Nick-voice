/**
 * What a person sees, and what only the person running this server sees.
 *
 * The console was written while the thing was being built, so it shows the loop:
 * planner names, provider labels, session ids, JSON, "recipes only (no key)". Useful
 * to me, corrosive to anyone else — and a list of things to probe for someone who
 * means harm.
 *
 * `?dev=1` brings all of it back. Nothing is deleted: it is just no longer the
 * first thing a stranger reads.
 */
export const DEV =
  typeof location !== 'undefined' &&
  (new URLSearchParams(location.search).get('dev') === '1' ||
    (typeof localStorage !== 'undefined' && localStorage.getItem('nick_dev') === '1'));
