// The page's own rules around its link to the server (kitten's ResumeLink in net.js; kitten/README.md "Restarts"):
// the clock held still through a server restart, and a reload for a server of another build at the page's next natural
// break, never mid-turn, at most once per tab for a pair of builds, so a stale cache can't loop. DOM-free.

/** kitten's notice words (kitten/web/reconnect.ts LINK_TEXT). */
export { LINK_TEXT } from '../../kitten/web/reconnect.ts';

/**
 * The clock the page reads, held still from a server restart's message until the server answers again after it: the
 * server pauses a running turn while it restarts, so the page shows it paused, and a tap meanwhile settles the turn at
 * the moment the server stopped.
 */
export function createFreeze(read = () => Date.now()) {
  /** @type {number | null} */
  let at = null;
  return {
    now: () => (at === null ? read() : at),
    get frozen() { return at !== null; },
    freeze() { if (at === null) { at = read(); } },
    unfreeze() { at = null; },
  };
}

/**
 * A server of another build: the key of the (page build -> server build) pair when the page should reload for it, or
 * null (the same build, a dev build on either side, or this tab already reloaded for that pair).
 */
export function reloadFor(pageBuild, serverBuild, storage) {
  if (!pageBuild || !serverBuild || pageBuild === 'dev' || serverBuild === 'dev' || pageBuild === serverBuild) { return null; }
  const key = `gcReloaded:${pageBuild}>${serverBuild}`;
  try { if (storage && storage.getItem(key) !== null) { return null; } } catch { return null; }
  return key;
}

/** A natural break for a reload: not in a running game, or the page hidden. Never mid-turn on screen. */
export function atBreak({ view, game, hidden }) {
  return !!hidden || view !== 'game' || !game || game.state !== 'active';
}

/** Marks the reload for `key` and says whether it may happen: only when the tab will remember it (storage that takes
 * the write but can't give it back would loop). */
export function markReload(key, storage) {
  try {
    storage.setItem(key, 'reloaded');
    return storage.getItem(key) === 'reloaded';
  } catch { return false; }
}
