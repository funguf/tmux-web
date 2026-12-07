/**
 * Layout persistence and user preferences.
 *
 * The layout document (opaque to the backend) is
 *   { schema: 1, dockview: api.toJSON(), maximizedPanelId: "p-…"|null, prefs: {...} }
 * and is stored with PUT /api/layout. Saves are debounced (300 ms), identical
 * serialisations are skipped, failures are retried, and pagehide flushes with
 * fetch(..., {keepalive: true}). Layout events from other clients are never applied
 * here; the app only offers a [Load] toast.
 *
 * The server keeps one layout document with a version. Every PUT carries the version this
 * page last loaded or saved (base_version); when another page saved in between, the server
 * answers 409 "stale" and stores nothing. The stale layout is then never resent: the app's
 * stale handler (setStaleHandler) loads and applies the latest one. At most one PUT is in
 * flight; a save requested meanwhile is sent once the response (and so the new version)
 * is known. Small PUTs always use keepalive, so a PUT in flight survives the page unloading;
 * a pagehide flush while one is in flight sends the latest layout at once, as a keepalive PUT
 * on version + 1 (it assumes the in-flight one succeeds; if not, the server answers 409 and
 * nothing is lost that was not already lost). Saves wait until the startup load is applied
 * (enable()), and the tracked version only moves forward except through load().
 *
 * Events: "prefs" (prefs, changedKey), "saved" (version).
 */
import { EventHub } from './emitter.js';
import { toast } from './toast.js';
import { clamp, errorMessage, uid } from './dom.js';

export const SCHEMA_VERSION = 1;
export const DEFAULT_PREFS = Object.freeze({ fontSize: 13, copyOnSelect: true, webgl: true });
export const FONT_SIZE_MIN = 8;
export const FONT_SIZE_MAX = 32;
const RETRY_DELAY_MS = 5000;
/** A PUT whose body is smaller than this goes out with keepalive (the fetch limit is about 64 KB). */
const KEEPALIVE_MAX_BYTES = 60000;

/** Merge untrusted prefs over `base`, keeping only valid values. */
export function sanitizePrefs(raw, base = DEFAULT_PREFS) {
  const prefs = { ...base };
  if (raw && typeof raw === 'object') {
    if (typeof raw.fontSize === 'number' && Number.isFinite(raw.fontSize)) {
      prefs.fontSize = clamp(Math.round(raw.fontSize), FONT_SIZE_MIN, FONT_SIZE_MAX);
    }
    if (typeof raw.copyOnSelect === 'boolean') prefs.copyOnSelect = raw.copyOnSelect;
    if (typeof raw.webgl === 'boolean') prefs.webgl = raw.webgl;
  }
  return prefs;
}

export class LayoutPersistence extends EventHub {
  /**
   * @param {import('./api.js').Api} api
   * @param {{debounceMs?: number}} [options]
   */
  constructor(api, { debounceMs = 300 } = {}) {
    super();
    this.api = api;
    this.debounceMs = debounceMs;
    /** identifies this page load in PUT /api/layout and the "layout" event */
    this.clientId = uid('c-', 6);
    this.prefs = { ...DEFAULT_PREFS };
    this.version = 0;
    /** @type {string|null} serialisation of the last document known to be on the server */
    this.lastSaved = null;
    /** @type {(() => {dockview: any, maximizedPanelId: string|null}) | null} */
    this.snapshotProvider = null;
    this.timer = null;
    this.retryTimer = null;
    this.suspended = 0;
    /** true while a PUT is in flight */
    this.putting = false;
    /** serialisation carried by the PUT in flight */
    this.inflightText = null;
    /** the optimistic keepalive PUT of a flush made while another was in flight, or null */
    this.optimistic = null;
    /** the version of the document `lastSaved` stands for */
    this.savedVersion = 0;
    /** false until the startup load has been applied (enable()); saves are dropped before */
    this.enabled = false;
    /** true while the latest layout is being fetched and applied after a 409 */
    this.recovering = false;
    /** a save was requested while a PUT was in flight: {keepalive} */
    this.queued = null;
    /** @type {(() => Promise<void>) | null} loads and applies the latest layout after a 409 */
    this.staleHandler = null;
    this.failing = false;
  }

  /** Provide the function that captures the current workspace state. */
  setSnapshotProvider(fn) {
    this.snapshotProvider = fn;
  }

  /** Allow saving: the startup load has been applied (or given up on). */
  enable() {
    this.enabled = true;
  }

  /** Move the tracked version forward only (a late response must never move it back). */
  #adoptVersion(version) {
    if (typeof version === 'number' && version > this.version) this.version = version;
  }

  /** Provide the function that loads and applies the latest layout when a save is refused as stale. */
  setStaleHandler(fn) {
    this.staleHandler = fn;
  }

  /** GET /api/layout (and adopt its version as the base of later saves). Resolves to {version, updated_at, layout}. */
  async load() {
    const result = await this.api.getLayout();
    // An explicit full load: this is the version of the layout the page is about to show.
    this.version = result?.version ?? 0;
    this.savedVersion = this.version;
    return result;
  }

  /** Adopt the prefs stored in a layout document. */
  applyDocumentPrefs(doc) {
    this.#replacePrefs(sanitizePrefs(doc?.prefs, DEFAULT_PREFS), null);
  }

  /** Change one preference (persisted with the layout). */
  setPref(key, value) {
    const next = sanitizePrefs({ ...this.prefs, [key]: value }, this.prefs);
    if (next[key] === this.prefs[key]) return;
    this.#replacePrefs(next, key);
    this.schedule();
  }

  #replacePrefs(next, changedKey) {
    const changed = Object.keys(next).filter((key) => next[key] !== this.prefs[key]);
    this.prefs = next;
    if (changedKey) this.emit('prefs', this.prefs, changedKey);
    else for (const key of changed) this.emit('prefs', this.prefs, key);
  }

  /** Stop saving (e.g. while a layout is being restored). Calls nest. */
  suspend() {
    this.suspended += 1;
    this.#clearTimer();
  }

  resume() {
    this.suspended = Math.max(0, this.suspended - 1);
  }

  /** Request a save in `debounceMs` (coalesces bursts of changes). */
  schedule() {
    if (this.suspended > 0 || !this.enabled || this.recovering) return;
    this.#clearTimer();
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.save();
    }, this.debounceMs);
  }

  #clearTimer() {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  /** The document that would be saved right now. */
  buildDocument() {
    if (!this.snapshotProvider) throw new Error('layout persistence has no snapshot provider');
    const { dockview, maximizedPanelId } = this.snapshotProvider();
    return { schema: SCHEMA_VERSION, dockview, maximizedPanelId: maximizedPanelId ?? null, prefs: { ...this.prefs } };
  }

  /** Treat the current workspace state as already saved (after load / restore). */
  markSaved() {
    try {
      this.lastSaved = JSON.stringify(this.buildDocument());
      this.savedVersion = this.version;
    } catch (err) {
      console.error('tmux-web: cannot serialise layout', err);
    }
  }

  /**
   * Save now unless the serialised layout equals the last saved one. With a PUT already in
   * flight the request is queued (resolves to false) and runs when that PUT has answered;
   * a flush (`keepalive`) also sends at once, see #sendOptimistic.
   * @returns {Promise<boolean>} true when a PUT succeeded
   */
  async save({ keepalive = false } = {}) {
    this.#clearTimer();
    if (this.suspended > 0 || !this.enabled || this.recovering || !this.snapshotProvider) return false;
    let doc;
    let text;
    try {
      doc = this.buildDocument();
      text = JSON.stringify(doc);
    } catch (err) {
      console.error('tmux-web: cannot serialise layout', err);
      return false;
    }
    if (this.putting) {
      if (text === this.inflightText) return false;
      this.queued = { keepalive: keepalive || (this.queued?.keepalive ?? false) };
      if (keepalive) this.#sendOptimistic(doc, text);
      return false;
    }
    if (text === this.lastSaved) return false;
    this.putting = true;
    this.inflightText = text;
    let stale = false;
    try {
      const result = await this.api.putLayout(doc, this.clientId, this.version, { keepalive: smallEnough(text) });
      this.#saved(text, result);
      return true;
    } catch (err) {
      if (err?.status === 409 && err.code === 'stale') {
        stale = true;
        return false;
      }
      this.#reportFailure(err);
      // A client error (too large, bad request, auth) will not fix itself: wait for the next change.
      const clientError = err?.status >= 400 && err.status < 500;
      if (!clientError) this.#scheduleRetry();
      return false;
    } finally {
      this.putting = false;
      this.inflightText = null;
      const queued = this.queued;
      this.queued = null;
      if (stale) void this.#recoverFromStale();
      else if (queued) void this.#runQueued(queued);
    }
  }

  /** A PUT of `text` succeeded. */
  #saved(text, result) {
    const version = typeof result?.version === 'number' ? result.version : this.version;
    this.#adoptVersion(version);
    if (version >= this.savedVersion) {
      this.savedVersion = version;
      this.lastSaved = text;
    }
    this.failing = false;
    this.emit('saved', this.version);
  }

  async #runQueued(queued) {
    // A flush's optimistic PUT may still be on its way: let it settle so its version is known.
    if (this.optimistic) await this.optimistic;
    await this.save(queued);
  }

  /**
   * A flush while a PUT is in flight (the page may be going away): send the latest layout now,
   * as keepalive, on version + 1, assuming the PUT in flight succeeds. If it does not (or it
   * arrives second), the server answers 409 and the queued save runs normally afterwards.
   */
  #sendOptimistic(doc, text) {
    if (this.optimistic || !smallEnough(text)) return;
    this.optimistic = this.api
      .putLayout(doc, this.clientId, this.version + 1, { keepalive: true })
      .then((result) => this.#saved(text, result))
      .catch(() => {})
      .finally(() => {
        this.optimistic = null;
      });
  }

  /**
   * Another page saved first: drop our layout (and any save queued on it) and take the latest
   * (never resend the stale one). Saves requested once it is applied run normally.
   */
  async #recoverFromStale() {
    this.#clearTimer();
    this.queued = null;
    if (!this.staleHandler) return;
    this.recovering = true;
    try {
      await this.staleHandler();
    } catch (err) {
      console.error('tmux-web: cannot load the latest layout', err);
      toast.error(`Could not load the latest layout: ${errorMessage(err)}`);
    } finally {
      this.recovering = false;
    }
  }

  /** Fire-and-forget save for pagehide / visibilitychange (uses keepalive). */
  flush() {
    void this.save({ keepalive: true });
  }

  #reportFailure(err) {
    if (this.failing) return;
    this.failing = true;
    toast.error(`Could not save the layout: ${errorMessage(err)}`);
  }

  #scheduleRetry() {
    if (this.retryTimer !== null) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.save();
    }, RETRY_DELAY_MS);
  }
}

/** Whether a PUT of this serialised layout fits a keepalive request. */
function smallEnough(text) {
  return new TextEncoder().encode(text).length + 200 < KEEPALIVE_MAX_BYTES;
}
