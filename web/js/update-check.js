/**
 * Reload the page after the server was updated (CONTRACT §7.1, "Updates").
 *
 * The page knows the build it was served from (`<meta name="tmux-web-build">`). When the events
 * socket comes back after a drop, `/api/info` tells which build the server runs now; a different
 * one means this page runs old code, so it reloads itself. Layout and sessions are restored on
 * load, so a reload loses nothing.
 */

/** Never reload twice for the same target build within this time (loop guard). */
export const RELOAD_GUARD_MS = 60_000;
const RELOAD_DELAY_MS = 1000;
const STORAGE_KEY = 'tmux-web-reloaded-for';

/** The build id this page was served with, or null when unknown (page from an old cache). */
export function pageBuild() {
  const content = document.querySelector('meta[name="tmux-web-build"]')?.getAttribute('content');
  return content ? content : null;
}

function recentlyReloadedFor(build) {
  try {
    const last = JSON.parse(sessionStorage.getItem(STORAGE_KEY) ?? 'null');
    return Boolean(last) && last.build === build && Date.now() - last.at < RELOAD_GUARD_MS;
  } catch {
    return false;
  }
}

function rememberReload(build) {
  try {
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify({ build, at: Date.now() }));
  } catch {
    // storage unavailable: the loop guard is best effort
  }
}

/**
 * @param {{api: {info: () => Promise<{build?: string}>}, toast: {info: (message: string) => unknown}}} deps
 * @returns {Promise<boolean>} true when a reload was scheduled
 */
export async function reloadIfUpdated({ api, toast }) {
  const mine = pageBuild();
  if (mine === null) return false;
  let info;
  try {
    info = await api.info();
  } catch {
    return false;
  }
  const current = info?.build;
  if (typeof current !== 'string' || current === '' || current === mine) return false;
  if (recentlyReloadedFor(current)) return false;
  rememberReload(current);
  toast.info('tmux-web was updated, reloading…');
  setTimeout(() => location.reload(), RELOAD_DELAY_MS);
  return true;
}
