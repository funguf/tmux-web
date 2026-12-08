/**
 * A panel whose attach socket died must not sit out the rest of its backoff timer (up to 10 s)
 * once the server is reachable again: it retries at once when the status stream reconnects, when
 * the window fires `online`, and when the document becomes visible again (CONTRACT §8.6 item 6).
 *
 * The harness blocks `/ws/attach` with a Playwright route, so a panel climbs its backoff while
 * tmux-web and the status stream stay up — which is what a page left open across a tmux-web
 * restart or a laptop sleep looks like from the browser's side. Each signal is sent only once the
 * overlay countdown still shows at least 8 s, so the reconnect that follows can only come from the
 * signal: the panel's own timer is seconds away.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as ui from '../lib/app.js';
import { useEnv } from '../lib/suite.js';
import { waitFor } from '../lib/wait.js';

/** Seconds left on the "Retrying in Ns…" line, or null while it is not shown. */
async function secondsLeft(page) {
  const text = await page.getByTestId('overlay-hint').textContent({ timeout: 2000 });
  const match = /Retrying in (\d+)s/.exec(text ?? '');
  return match ? Number(match[1]) : null;
}

/**
 * Gate the page's two WebSockets: with a gate open the socket is proxied to tmux-web, with it
 * closed the connection is refused. `live` keeps the route of the current (or most recent)
 * connection of each kind, so a test can drop one from the outside.
 */
async function gateSockets(page, gate) {
  const live = { events: null, attach: [] };
  for (const kind of ['events', 'attach']) {
    await page.routeWebSocket((url) => url.pathname === `/ws/${kind}`, (ws) => {
      if (kind === 'events') live.events = ws;
      else live.attach.push(ws);
      if (gate[kind]) ws.connectToServer();
      else void ws.close({ code: 1011, reason: 'e2e: blocked' });
    });
  }
  return live;
}

/** Milliseconds until the panel of `session` is connected again; throws when it takes over `timeout`. */
async function untilConnected(page, session, timeout) {
  const started = Date.now();
  await waitFor(
    `the panel of ${session} to reconnect`,
    async () => (await ui.panelOf(page, session))?.connected === true,
    { timeout, interval: 100 },
  );
  return Date.now() - started;
}

describe('waiting panels retry as soon as the server is reachable', () => {
  const ctx = useEnv('panel-reconnect');
  let counter = 0;

  /** A tmux session with a name of its own. */
  function makeSession(prefix) {
    const { env } = ctx;
    counter += 1;
    const name = `${prefix}-${counter}`;
    env.tmux.newSession(name, { cwd: env.dir(name) });
    return name;
  }

  /**
   * A page whose attach sockets are refused: the panel of `name` is `waiting` and has climbed its
   * backoff to the 8 s step or beyond.
   * @returns {Promise<{page: any, panel: any, gate: {attach: boolean, events: boolean}, live: any}>}
   */
  async function openWaitingPanel(name) {
    const gate = { attach: false, events: true };
    let live;
    const page = await ctx.env.freshPage({
      beforeOpen: async (p) => {
        live = await gateSockets(p, gate);
      },
    });
    const panel = await ui.addPanel(page, name, { connected: false });
    const overlay = page.getByTestId('panel-overlay');
    await waitFor('the panel to be waiting', async () => (await overlay.getAttribute('data-kind')) === 'waiting');
    await waitFor('the backoff to reach its long step', async () => (await secondsLeft(page)) >= 8, {
      timeout: 45_000,
      interval: 250,
    });
    return { page, panel, gate, live };
  }

  it('retries at once when the status stream reconnects, not when its backoff ends', { timeout: 120_000 }, async () => {
    const { env } = ctx;
    const name = makeSession('stream');
    const { page, panel, gate, live } = await openWaitingPanel(name);
    const left = await secondsLeft(page);

    // tmux-web is reachable again: attach may connect, and the status stream drops and returns.
    gate.attach = true;
    await live.events.close({ code: 1011, reason: 'e2e: server restarted' });
    await waitFor('the status stream to reconnect', async () => (await page.getByTestId('status-pill').getAttribute('data-state')) === 'ok', {
      timeout: 20_000,
    });
    const reconnectMs = await untilConnected(page, name, 4000);

    // The status socket returns about a second after it was dropped; the panel's own retry is still
    // at least `left - 1` seconds away, so nothing but the reconnect signal attached it this fast.
    assert.ok(
      reconnectMs <= 4000,
      `the panel reconnected ${reconnectMs}ms after the signal, with ${left}s of backoff still to run`,
    );
    await waitFor('the overlay to go', async () => !(await page.getByTestId('panel-overlay').isVisible()));
    assert.equal((await ui.panelOf(page, name))?.connected, true);

    // A live attach, not just a socket state: what is typed comes back through the proxy.
    await ui.clickTerminal(page, panel.id);
    await ui.waitForTerminalFocus(page, panel.id);
    await ui.typeLine(page, 'echo back-quickly');
    await ui.waitForScreen(page, panel.id, (line) => line === 'back-quickly');
    assert.equal(env.tmux.clientCount(name), 1, 'one attach client, no leftovers of the refused attempts');
    assert.deepEqual(page.__errors, []);
  });

  it('retries at once when the browser is back online or the tab is shown again', { timeout: 120_000 }, async () => {
    const name = makeSession('signal');
    const { page, gate, live } = await openWaitingPanel(name);

    // The browser notices the network again. (The harness cannot drop a loopback connection, so
    // the event the browser would fire is fired here; the app only has the event to go by.)
    gate.attach = true;
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await untilConnected(page, name, 3000);

    // Back into the backoff, then the tab is looked at again.
    gate.attach = false;
    await live.attach.at(-1).close({ code: 1011, reason: 'e2e: dropped' });
    await waitFor(
      'the panel to be waiting again',
      async () => (await page.getByTestId('panel-overlay').getAttribute('data-kind')) === 'waiting',
    );
    await waitFor('the backoff to reach its long step again', async () => (await secondsLeft(page)) >= 8, {
      timeout: 45_000,
      interval: 250,
    });
    const left = await secondsLeft(page);
    gate.attach = true;
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await untilConnected(page, name, 3000);
    assert.ok(left >= 8, `the visibility signal fired with ${left}s of backoff still to run`);
    assert.deepEqual(page.__errors, []);
  });
});
