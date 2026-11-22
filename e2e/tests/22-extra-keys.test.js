/**
 * The extra-keys bar for phones: Esc, Tab, Ctrl, Alt, arrows and symbols that the soft keyboard
 * lacks, sticky Ctrl/Alt, the top-bar button that shows and hides it (off by default, touch
 * screens only), and a layout that keeps the terminal above the bar (and the bar inside the
 * visual viewport).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import * as ui from '../lib/app.js';
import { TEST, useEnv } from '../lib/suite.js';
import { sleep, waitFor } from '../lib/wait.js';

const KEY_IDS = ['paste', 'esc', 'tab', 'ctrl', 'alt', 'left', 'down', 'up', 'right', 'pipe', 'slash', 'dash', 'tilde', 'ctrlc'];
/** Set TMUX_WEB_SHOT_DIR to save screenshots of the bar (none by default). */
const SHOTS = process.env.TMUX_WEB_SHOT_DIR ?? '';

describe('extra keys bar', () => {
  const ctx = useEnv('extra-keys');
  let sessions = 0;

  /**
   * A phone-sized touch page (like 17-touch-scroll) with one panel at a prompt. The bar is hidden
   * by default; `showBar` taps the top-bar button to show it.
   */
  async function openMobile({ viewport = { width: 390, height: 664 }, showBar = true } = {}) {
    const { env } = ctx;
    sessions += 1;
    const session = `xk-${sessions}`;
    env.tmux.newSession(session, { cwd: env.dir(session) });
    await env.closePage();
    await env.resetLayout();
    const context = await env.browser.newContext({ viewport, hasTouch: true, isMobile: true });
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(env.server.url).origin });
    const page = await context.newPage();
    env.context = context;
    env.page = page;
    page.__errors = [];
    page.on('pageerror', (err) => page.__errors.push(String(err?.stack ?? err)));
    page.on('console', (msg) => {
      if (msg.type() === 'error') page.__errors.push(`console: ${msg.text()}`);
    });
    await env.openApp(page);
    const panel = await ui.addPanel(page, session);
    await ui.waitForPrompt(page, panel.id);
    await ui.clickTerminal(page, panel.id);
    await ui.waitForTerminalFocus(page, panel.id);
    if (showBar) {
      await toggleButton(page).tap();
      await page.getByTestId('extra-keys').waitFor({ state: 'visible' });
    }
    return { page, panel, session };
  }

  const toggleButton = (page) => page.getByTestId('extra-keys-btn');
  const focusInTerminal = (page) => page.evaluate(() => (document.activeElement?.className ?? '').includes('xterm-helper-textarea'));
  const key = (page, id) => page.getByTestId(`extra-key-${id}`);
  const tap = (page, id) => key(page, id).tap();
  const barVisible = (page) => page.getByTestId('extra-keys').isVisible();
  const lines = (page, panel) => ui.screenLines(page, panel.id);

  /** Run `cat -v` on a cleared screen and wait for it to be reading. */
  async function startCat(page, panel) {
    await ui.typeLine(page, 'clear');
    await waitFor('the screen to clear', async () => (await lines(page, panel)).filter((l) => l.startsWith('$')).length === 1);
    await ui.typeLine(page, 'cat -v');
    await sleep(300);
  }
  async function endCat(page, panel) {
    await tap(page, 'ctrlc');
    await waitFor('cat to end', async () => (await lines(page, panel)).some((l) => l.includes('^C')) && (await lines(page, panel)).some((l) => l.startsWith('$')));
  }

  it('is off by default: no button and no bar on a desktop, a button on a phone', TEST, async () => {
    const { env } = ctx;
    const page = await env.freshPage();
    env.tmux.newSession('xk-desktop', { cwd: env.dir('xk-desktop') });
    await ui.addPanel(page, 'xk-desktop');
    assert.equal(await barVisible(page), false, 'no bar on a mouse device');
    assert.equal(await page.getByTestId('extra-keys').count(), 1);
    assert.equal(await toggleButton(page).count(), 1);
    assert.equal(await toggleButton(page).isVisible(), false, 'no button on a mouse device');

    const mobile = await openMobile({ showBar: false });
    assert.equal(await mobile.page.evaluate(() => matchMedia('(any-pointer: coarse)').matches), true);
    assert.equal(await barVisible(mobile.page), false, 'the bar is hidden by default');
    assert.equal(await toggleButton(mobile.page).isVisible(), true);
    assert.equal(await toggleButton(mobile.page).getAttribute('aria-pressed'), 'false');
    assert.equal(await toggleButton(mobile.page).getAttribute('aria-label'), 'Show extra keys (Esc, Tab, Ctrl, Alt, arrows)');
    assert.equal(await mobile.page.getByTestId('extra-keys-mode').count(), 0, 'the old setting is gone');
    // The button sits right after "Add panel".
    const order = await mobile.page.evaluate(() =>
      [...document.querySelector('.top-right').children].map((node) => node.dataset.testid),
    );
    assert.deepEqual(order.slice(0, 2), ['add-panel-btn', 'extra-keys-btn']);
    // The top bar neither wraps nor overflows at phone width.
    const bar = await mobile.page.evaluate(() => {
      const top = document.getElementById('top-bar');
      return { scrollWidth: top.scrollWidth, clientWidth: top.clientWidth, height: top.getBoundingClientRect().height };
    });
    assert.ok(bar.scrollWidth <= bar.clientWidth, `the top bar overflows: ${JSON.stringify(bar)}`);
    if (SHOTS) {
      fs.mkdirSync(SHOTS, { recursive: true });
      await mobile.page.screenshot({ path: path.join(SHOTS, 'phone-top-bar.png') });
    }
    assert.deepEqual(mobile.page.__errors, []);
  });

  it('the button shows and hides the bar, keeps the terminal focused and is remembered', TEST, async () => {
    const { page, panel } = await openMobile({ showBar: false });
    assert.equal(await page.evaluate(() => localStorage.getItem('tmux-web.extraKeysShown')), null);
    // The old Auto / Always / Never key is ignored and removed.
    await page.evaluate(() => localStorage.setItem('tmux-web.extraKeys', 'on'));
    await ui.reloadApp(page);
    assert.equal(await barVisible(page), false, 'the old "on" mode does not show the bar');
    assert.equal(await page.evaluate(() => localStorage.getItem('tmux-web.extraKeys')), null, 'the old key is removed');

    await ui.clickTerminal(page, panel.id);
    await ui.waitForTerminalFocus(page, panel.id);
    await toggleButton(page).tap();
    await page.getByTestId('extra-keys').waitFor({ state: 'visible' });
    assert.equal(await toggleButton(page).getAttribute('aria-pressed'), 'true');
    assert.equal(await toggleButton(page).getAttribute('aria-label'), 'Hide extra keys');
    assert.equal(await page.evaluate(() => localStorage.getItem('tmux-web.extraKeysShown')), '1');
    assert.equal(await focusInTerminal(page), true, 'the button did not take the focus from the terminal');
    await ui.waitForTerminalFocus(page, panel.id);

    await ui.reloadApp(page);
    assert.equal(await barVisible(page), true, 'shown survives a reload');
    assert.equal(await toggleButton(page).getAttribute('aria-pressed'), 'true');

    await toggleButton(page).tap();
    await page.getByTestId('extra-keys').waitFor({ state: 'hidden' });
    assert.equal(await toggleButton(page).getAttribute('aria-pressed'), 'false');
    assert.equal(await page.evaluate(() => localStorage.getItem('tmux-web.extraKeysShown')), null);
    await ui.reloadApp(page);
    assert.equal(await barVisible(page), false, 'hidden survives a reload');
    assert.deepEqual(page.__errors, []);
  });

  it('hiding the bar turns an armed or locked Ctrl off', TEST, async () => {
    const { page, panel } = await openMobile();
    await startCat(page, panel);
    await tap(page, 'ctrl');
    assert.equal(await key(page, 'ctrl').getAttribute('aria-pressed'), 'true');
    await toggleButton(page).tap();
    await page.getByTestId('extra-keys').waitFor({ state: 'hidden' });
    await toggleButton(page).tap();
    await page.getByTestId('extra-keys').waitFor({ state: 'visible' });
    assert.equal(await key(page, 'ctrl').getAttribute('aria-pressed'), 'false', 'Ctrl is off again');
    assert.equal(await key(page, 'ctrl').getAttribute('class'), 'extra-key');
    await page.keyboard.type('g');
    await waitFor('a plain g, not ^G', async () => (await lines(page, panel)).some((l) => l === 'g'));
    await page.keyboard.press('Enter');

    // A locked Alt is cleared too, also while the bar is hidden (so a hidden Alt cannot linger).
    await key(page, 'alt').dispatchEvent('click');
    await key(page, 'alt').dispatchEvent('click');
    assert.ok((await key(page, 'alt').getAttribute('class')).includes('is-locked'));
    await toggleButton(page).tap();
    await page.getByTestId('extra-keys').waitFor({ state: 'hidden' });
    await page.keyboard.type('x');
    await waitFor('a plain x, not ^[x', async () => (await lines(page, panel)).some((l) => l === 'x'));
    await toggleButton(page).tap();
    await page.getByTestId('extra-keys').waitFor({ state: 'visible' });
    assert.equal(await key(page, 'alt').getAttribute('aria-pressed'), 'false');
    await endCat(page, panel);
    assert.deepEqual(page.__errors, []);
  });

  it('shows all 14 keys on a phone', TEST, async () => {
    const mobile = await openMobile();
    const ids = await mobile.page.locator('.extra-keys .extra-key').evaluateAll((nodes) => nodes.map((n) => n.dataset.key));
    assert.deepEqual(ids, KEY_IDS);
    for (const id of KEY_IDS) await key(mobile.page, id).scrollIntoViewIfNeeded();
    const bar = mobile.page.getByTestId('extra-keys');
    assert.equal(await bar.getAttribute('role'), 'toolbar');
    assert.equal(await bar.getAttribute('aria-label'), 'Extra keys');
    for (const id of KEY_IDS) assert.ok(await key(mobile.page, id).getAttribute('aria-label'));
    assert.deepEqual(mobile.page.__errors, []);
  });

  it('esc, arrows (normal and application cursor mode) and ^C reach the terminal', TEST, async () => {
    const { page, panel } = await openMobile();
    await startCat(page, panel);
    await tap(page, 'esc');
    await tap(page, 'up');
    await waitFor('^[ then ^[[A', async () => (await lines(page, panel)).some((l) => l.includes('^[^[[A')));
    await tap(page, 'pipe');
    await tap(page, 'slash');
    await tap(page, 'dash');
    await tap(page, 'tilde');
    await waitFor('the symbols', async () => (await lines(page, panel)).some((l) => l.includes('|/-~')));
    await endCat(page, panel);

    await ui.typeLine(page, "printf '\\033[?1h'");
    await startCat(page, panel);
    await tap(page, 'up');
    await waitFor('^[OA', async () => (await lines(page, panel)).some((l) => l.includes('^[OA')));
    await endCat(page, panel);
    await ui.typeLine(page, "printf '\\033[?1l'");
    assert.deepEqual(page.__errors, []);
  });

  it('Ctrl and Alt are sticky for one key, or locked by a double tap', TEST, async () => {
    const { page, panel } = await openMobile();
    await startCat(page, panel);
    const has = async (text) => (await lines(page, panel)).some((l) => l === text);

    await tap(page, 'ctrl');
    assert.equal(await key(page, 'ctrl').getAttribute('aria-pressed'), 'true');
    assert.ok((await key(page, 'ctrl').getAttribute('class')).includes('is-armed'));
    await page.keyboard.type('g');
    await waitFor('^G', async () => has('^G'));
    assert.equal(await key(page, 'ctrl').getAttribute('aria-pressed'), 'false');
    await page.keyboard.type('g');
    await waitFor('^G then a plain g', async () => has('^Gg'));
    await page.keyboard.press('Enter');

    await tap(page, 'alt');
    await page.keyboard.type('x');
    await waitFor('^[x', async () => has('^[x'));
    await page.keyboard.press('Enter');

    await tap(page, 'ctrl');
    await tap(page, 'up');
    await waitFor('ctrl+up', async () => (await lines(page, panel)).some((l) => l.includes('^[[1;5A')));
    assert.equal(await key(page, 'ctrl').getAttribute('aria-pressed'), 'false');
    await tap(page, 'alt');
    await tap(page, 'ctrl');
    await tap(page, 'left');
    await waitFor('ctrl+alt+left', async () => (await lines(page, panel)).some((l) => l.includes('^[[1;7D')));
    await page.keyboard.press('Enter');

    // Double tap locks.
    await key(page, 'ctrl').dispatchEvent('click');
    await key(page, 'ctrl').dispatchEvent('click');
    assert.ok((await key(page, 'ctrl').getAttribute('class')).includes('is-locked'));
    await page.keyboard.type('gg');
    await waitFor('^G^G', async () => has('^G^G'));
    assert.ok((await key(page, 'ctrl').getAttribute('class')).includes('is-locked'), 'still locked');
    await sleep(400);
    await tap(page, 'ctrl');
    assert.equal(await key(page, 'ctrl').getAttribute('aria-pressed'), 'false');
    await page.keyboard.type('g');
    await waitFor('a plain g', async () => (await lines(page, panel)).some((l) => l.startsWith('^G^Gg')));
    await page.keyboard.press('Enter');
    await endCat(page, panel);
    assert.deepEqual(page.__errors, []);
  });

  it('Paste types the clipboard text into the terminal, keeps the focus and leaves Ctrl armed', TEST, async () => {
    const { page, panel } = await openMobile();
    await startCat(page, panel);
    await ui.writeClipboard(page, 'pasted-from-bar-42');
    await tap(page, 'ctrl');
    await tap(page, 'paste');
    await waitFor('the pasted text', async () => (await lines(page, panel)).some((l) => l.includes('pasted-from-bar-42')));
    assert.equal(await key(page, 'ctrl').getAttribute('aria-pressed'), 'true', 'Ctrl is still armed');
    assert.ok((await key(page, 'ctrl').getAttribute('class')).includes('is-armed'));
    assert.equal(await focusInTerminal(page), true, 'the terminal keeps the focus');
    await tap(page, 'ctrl');
    await endCat(page, panel);
    assert.deepEqual(page.__errors, []);
  });

  it('tapping a key leaves the keyboard focus in the terminal', TEST, async () => {
    const { page, panel } = await openMobile();
    for (const id of ['esc', 'ctrl', 'up', 'pipe', 'ctrl']) {
      await tap(page, id);
      const focused = await page.evaluate(() => document.activeElement?.className ?? '');
      assert.ok(focused.includes('xterm-helper-textarea'), `${id} stole the focus: ${focused}`);
    }
    await ui.waitForTerminalFocus(page, panel.id);
    await tap(page, 'ctrlc');
  });

  it('the terminal ends above the bar, also in a short viewport', TEST, async () => {
    const { page, panel } = await openMobile();
    const geometry = async () => {
      const screen = await ui.terminalPanel(page, panel.id).locator('.xterm-screen').boundingBox();
      const bar = await page.getByTestId('extra-keys').boundingBox();
      const view = await page.evaluate(() => ({ h: window.visualViewport?.height ?? innerHeight }));
      return { screenBottom: screen.y + screen.height, barTop: bar.y, barBottom: bar.y + bar.height, height: view.h };
    };
    let g = await waitFor('the terminal to refit above the bar', async () => {
      const current = await geometry();
      return current.screenBottom <= current.barTop + 0.5 ? current : null;
    });
    assert.ok(g.barBottom <= g.height + 0.5, `bar outside the viewport: ${JSON.stringify(g)}`);

    if (SHOTS) {
      fs.mkdirSync(SHOTS, { recursive: true });
      await page.screenshot({ path: path.join(SHOTS, 'extra-keys.png') });
      await tap(page, 'ctrl');
      await page.screenshot({ path: path.join(SHOTS, 'extra-keys-ctrl.png') });
      await tap(page, 'ctrl');
    }

    // Hiding the bar gives the space back to the terminal, showing it takes it again.
    await toggleButton(page).tap();
    await page.getByTestId('extra-keys').waitFor({ state: 'hidden' });
    const hiddenBottom = await waitFor('the terminal grows into the freed space', async () => {
      const screen = await ui.terminalPanel(page, panel.id).locator('.xterm-screen').boundingBox();
      const bottom = screen.y + screen.height;
      return bottom > g.screenBottom + 10 ? bottom : null;
    });
    const area = await ui.workArea(page);
    assert.ok(hiddenBottom <= area.y + area.height + 0.5, 'the terminal stays inside the work area');
    await toggleButton(page).tap();
    await page.getByTestId('extra-keys').waitFor({ state: 'visible' });
    await waitFor('the terminal ends above the bar again', async () => {
      g = await geometry();
      return g.screenBottom <= g.barTop + 0.5;
    });

    await page.setViewportSize({ width: 390, height: 400 });
    await waitFor('the layout to follow the viewport', async () => {
      g = await geometry();
      return g.barBottom <= 400.5 && g.screenBottom <= g.barTop + 0.5 && g.height <= 400.5;
    });
    assert.deepEqual(page.__errors, []);
  });
});
