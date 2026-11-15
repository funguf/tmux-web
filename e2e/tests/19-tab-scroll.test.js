/**
 * A group whose header is too narrow for all of its tabs keeps one row of tabs and scrolls it
 * sideways instead: no wrapping, no overflow dropdown, the mouse wheel and a touch swipe scroll
 * the strip, and the active tab is kept in view.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { before, describe, it } from 'node:test';
import * as ui from '../lib/app.js';
import { TEST, useEnv } from '../lib/suite.js';
import { sleep, waitFor } from '../lib/wait.js';

const SESSIONS = Array.from({ length: 10 }, (_, index) => `scroll-session-${index + 1}`);
const NARROW = { width: 640, height: 600 };
const WIDE = { width: 2400, height: 600 };
const PHONE = { width: 390, height: 664 };
/** Set TMUX_WEB_SHOT_DIR to save screenshots (none by default). */
const SHOTS = process.env.TMUX_WEB_SHOT_DIR ?? '';

/** Geometry of the only group: its header, scrolling strip, terminal screen and every tab. */
function geometry(page) {
  return page.evaluate(() => {
    const box = (element) => {
      const rect = element.getBoundingClientRect();
      return { top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right, height: rect.height };
    };
    const group = document.querySelector('.dv-groupview');
    const header = group.querySelector('.dv-tabs-and-actions-container');
    const strip = group.querySelector('.dv-tabs-container');
    const tabs = [...strip.querySelectorAll('.dv-tab')].map((tab) => {
      const rect = box(tab);
      return { ...rect, session: tab.querySelector('[data-testid="tab"]')?.dataset.session ?? null, active: tab.classList.contains('dv-active-tab') };
    });
    // Panels render in dockview's overlay ("always" renderer), not inside the group element.
    const activeId = window.__tmuxWeb.api.activePanel?.id;
    const visibleScreen = document.querySelector(`[data-testid="terminal-panel"][data-panel-id="${activeId}"] .xterm-screen`);
    return {
      group: box(group),
      header: box(header),
      strip: { ...box(strip), scrollLeft: strip.scrollLeft, scrollWidth: strip.scrollWidth, clientWidth: strip.clientWidth },
      content: box(group.querySelector('.dv-content-container')),
      screen: visibleScreen ? box(visibleScreen) : null,
      overflowDropdowns: [...group.querySelectorAll('.dv-tabs-overflow-dropdown-default, .dv-tabs-overflow-container')].filter(
        (node) => node.getClientRects().length > 0,
      ).length,
      tabs,
    };
  });
}

const rows = (layout) => new Set(layout.tabs.map((tab) => Math.round(tab.top))).size;
const scrollLeft = (page) => page.evaluate(() => document.querySelector('.dv-groupview .dv-tabs-container').scrollLeft);
const fullyInside = (tab, strip) => tab.left >= strip.left - 0.5 && tab.right <= strip.right + 0.5;
const tabNamed = (layout, session) => layout.tabs.find((tab) => tab.session === session);

describe('tabs stay on one line and scroll sideways', () => {
  const ctx = useEnv('tab-scroll');

  before(() => {
    for (const name of SESSIONS) ctx.env.tmux.newSession(name, { cwd: ctx.env.dir(name) });
  });

  it('one row of tabs, no dropdown, wheel scrolls, the active tab stays in view', TEST, async () => {
    const page = await ctx.env.freshPage({ viewport: NARROW });
    for (const name of SESSIONS) await ui.addPanel(page, name);
    assert.equal((await ui.groups(page)).length, 1, 'all panels share one group');

    const narrow = await waitFor('ten tabs and an overflowing strip', async () => {
      const layout = await geometry(page);
      return layout.tabs.length === 10 && layout.strip.scrollWidth > layout.strip.clientWidth ? layout : null;
    });
    assert.deepEqual(
      narrow.tabs.map((tab) => tab.session),
      SESSIONS,
      'every session has a tab, in order',
    );
    assert.equal(rows(narrow), 1, 'every tab has the same top');
    assert.ok(Math.abs(narrow.header.height - 32) <= 1, `the header is one 32px row (${narrow.header.height})`);
    assert.equal(narrow.overflowDropdowns, 0, 'no overflow dropdown is visible');
    assert.equal(await page.locator('.dv-tabs-overflow-dropdown-default').count(), 0, 'no overflow dropdown exists');
    assert.ok(narrow.content.top >= narrow.header.bottom - 0.5, 'the content starts below the header');
    assert.ok(narrow.content.top - narrow.header.bottom <= 1.5, 'and right below it');
    assert.ok(narrow.screen && narrow.screen.top >= narrow.header.bottom - 0.5, 'the terminal starts below the header');

    // The last tab is the active one (just added): it was scrolled fully into view.
    assert.ok(narrow.strip.scrollLeft > 0, 'the strip scrolled to the new active tab');
    assert.ok(fullyInside(tabNamed(narrow, SESSIONS.at(-1)), narrow.strip), 'the active last tab is fully visible');

    // A real mouse wheel over the strip scrolls it sideways (dockview's own wheel handler).
    await page.mouse.move(narrow.strip.left + 60, (narrow.strip.top + narrow.strip.bottom) / 2);
    await page.mouse.wheel(0, -2000);
    await waitFor('the wheel scrolls the strip back to the start', async () => (await scrollLeft(page)) === 0);
    const start = await scrollLeft(page);
    await page.mouse.wheel(0, 300);
    const moved = await waitFor('the wheel scrolls the strip sideways', async () => {
      const value = await scrollLeft(page);
      return value > start ? value : null;
    });
    assert.ok(moved > start);

    // Scroll to the end: the last tab is fully inside the header and a click activates it.
    await page.mouse.wheel(0, 5000);
    const end = await waitFor('the strip reaches its end', async () => {
      const layout = await geometry(page);
      return layout.strip.scrollLeft + layout.strip.clientWidth >= layout.strip.scrollWidth - 1 ? layout : null;
    });
    const last = tabNamed(end, SESSIONS.at(-1));
    assert.ok(fullyInside(last, end.strip), 'the last tab is fully inside the header');
    assert.ok(last.right <= end.header.right + 0.5, 'and inside the header box');

    // Activate the first tab (click), then the last again through the session picker.
    const visibleFirst = await waitFor('the first tab is reachable by scrolling back', async () => {
      await page.mouse.wheel(0, -5000);
      const layout = await geometry(page);
      return layout.strip.scrollLeft === 0 ? layout : null;
    });
    const firstTab = tabNamed(visibleFirst, SESSIONS[0]);
    await page.mouse.click((firstTab.left + firstTab.right) / 2, (firstTab.top + firstTab.bottom) / 2);
    await waitFor('the first tab becomes active', () =>
      page.evaluate((s) => window.__tmuxWeb.api.activePanel?.params?.session === s, SESSIONS[0]),
    );
    assert.equal(await scrollLeft(page), 0);

    // The picker lists the already-open last session; choosing it activates its (scrolled out) tab.
    await page.getByTestId('add-panel-btn').click();
    await ui.pickerItem(page, SESSIONS.at(-1)).click();
    const shown = await waitFor('the scrolled-out tab is scrolled fully into view', async () => {
      const layout = await geometry(page);
      const tab = tabNamed(layout, SESSIONS.at(-1));
      return tab.active && fullyInside(tab, layout.strip) ? layout : null;
    });
    assert.ok(shown.strip.scrollLeft > 0);
    assert.equal(rows(shown), 1);

    // Scroll to the start and back to the end, then click the last tab.
    await page.mouse.move(shown.strip.left + 60, (shown.strip.top + shown.strip.bottom) / 2);
    await page.mouse.wheel(0, -5000);
    await waitFor('back at the start', async () => (await scrollLeft(page)) === 0);
    await page.mouse.wheel(0, 5000);
    const atEnd = await waitFor('at the end again', async () => {
      const layout = await geometry(page);
      return layout.strip.scrollLeft + layout.strip.clientWidth >= layout.strip.scrollWidth - 1 ? layout : null;
    });
    const lastTab = tabNamed(atEnd, SESSIONS.at(-1));
    await page.mouse.click((lastTab.left + lastTab.right) / 2, (lastTab.top + lastTab.bottom) / 2);
    await waitFor('the last tab is active', () =>
      page.evaluate((s) => window.__tmuxWeb.api.activePanel?.params?.session === s, SESSIONS.at(-1)),
    );

    if (SHOTS) {
      fs.mkdirSync(SHOTS, { recursive: true });
      await page.mouse.wheel(0, -300);
      await page.screenshot({ path: path.join(SHOTS, 'tabs-desktop-640.png') });
    }

    // Widening the window keeps one row; everything fits, so nothing scrolls.
    await page.setViewportSize(WIDE);
    const wide = await waitFor('one row and no overflow once the window is wide', async () => {
      const layout = await geometry(page);
      return layout.strip.scrollWidth <= layout.strip.clientWidth ? layout : null;
    });
    assert.equal(rows(wide), 1);
    assert.ok(Math.abs(wide.header.height - 32) <= 1);
    assert.ok(wide.content.top >= wide.header.bottom - 0.5);
  });

  it('a restored layout keeps one scrollable row with its active tab in view', TEST, async () => {
    const { env } = ctx;
    const page = await env.freshPage({ viewport: NARROW });
    for (const name of SESSIONS) await ui.addPanel(page, name);
    await waitFor('overflow', async () => (await geometry(page)).strip.scrollWidth > (await geometry(page)).strip.clientWidth);
    await ui.reloadApp(page);
    const restored = await waitFor('the restored layout has one scrollable row', async () => {
      const layout = await geometry(page);
      return layout.tabs.length === 10 && layout.strip.scrollWidth > layout.strip.clientWidth ? layout : null;
    });
    assert.equal(rows(restored), 1);
    assert.ok(Math.abs(restored.header.height - 32) <= 1);
    const active = restored.tabs.find((tab) => tab.active);
    await waitFor('the restored active tab is scrolled into view', async () => {
      const layout = await geometry(page);
      const tab = layout.tabs.find((candidate) => candidate.active);
      return tab && fullyInside(tab, layout.strip);
    });
    assert.ok(active, 'there is an active tab');
    await page.mouse.move(restored.strip.left + 60, (restored.strip.top + restored.strip.bottom) / 2);
    await page.mouse.wheel(0, -3000);
    await page.mouse.wheel(0, 300);
    await waitFor('the wheel works on a restored strip', async () => (await scrollLeft(page)) > 0);

    // Wide window: no overflow, so the wheel does nothing to the strip (and is not swallowed).
    await page.setViewportSize(WIDE);
    await waitFor('no overflow', async () => {
      const layout = await geometry(page);
      return layout.strip.scrollWidth <= layout.strip.clientWidth;
    });
    const prevented = await page.evaluate(() => {
      const strip = document.querySelector('.dv-groupview .dv-tabs-container');
      const event = new WheelEvent('wheel', { deltaY: 200, bubbles: true, cancelable: true });
      strip.dispatchEvent(event);
      return event.defaultPrevented;
    });
    assert.equal(prevented, false, 'a wheel over a strip that does not overflow is not prevented');
  });

  it('on a phone, a touch swipe over the tabs scrolls the strip', TEST, async () => {
    const { env } = ctx;
    await env.closePage();
    await env.resetLayout();
    const context = await env.browser.newContext({ viewport: PHONE, hasTouch: true, isMobile: true });
    const page = await context.newPage();
    env.context = context;
    env.page = page;
    await env.openApp(page);
    for (const name of SESSIONS.slice(0, 6)) await ui.addPanel(page, name);
    const layout = await waitFor('the strip overflows on a phone', async () => {
      const current = await geometry(page);
      return current.tabs.length === 6 && current.strip.scrollWidth > current.strip.clientWidth ? current : null;
    });
    assert.equal(rows(layout), 1);
    assert.ok(Math.abs(layout.header.height - 32) <= 1);
    const touchAction = await page.evaluate(() => getComputedStyle(document.querySelector('.dv-tab')).touchAction);
    assert.equal(touchAction, 'pan-x');

    if (SHOTS) {
      fs.mkdirSync(SHOTS, { recursive: true });
      await page.screenshot({ path: path.join(SHOTS, 'phone-tabs-bar-hidden.png') });
      await page.getByTestId('extra-keys-btn').tap();
      await page.getByTestId('extra-keys').waitFor({ state: 'visible' });
      await sleep(500); // let the terminal refit above the bar
      await page.screenshot({ path: path.join(SHOTS, 'phone-tabs-bar-shown.png') });
      await page.getByTestId('extra-keys-btn').tap();
    }

    // Make the first tab the active one (touching a tab activates it, and activating scrolls it
    // into view, which would look like a swipe), then swipe left over it.
    await page.evaluate(() => {
      document.querySelector('.dv-groupview .dv-tabs-container').scrollLeft = 0;
    });
    await ui.tabFor(page, SESSIONS[0]).tap();
    await waitFor('the first tab is active', () =>
      page.evaluate((s) => window.__tmuxWeb.api.activePanel?.params?.session === s, SESSIONS[0]),
    );
    await sleep(500); // nothing may put the scroll position back
    const before = await scrollLeft(page);
    assert.equal(before, 0);
    const current = await geometry(page);
    const tab = current.tabs[0];
    const cdp = await context.newCDPSession(page);
    // A real touch sequence through CDP. (Input.synthesizeScrollGesture does nothing for touch in
    // this headless Chromium, not even on a bare page, so the touches are sent one by one.)
    const x = Math.round((tab.left + tab.right) / 2);
    const y = Math.round((tab.top + tab.bottom) / 2);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
    for (let step = 1; step <= 12; step += 1) {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x - step * 12, y }] });
      await sleep(16);
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    const after = await waitFor('the swipe scrolls the strip', async () => {
      const value = await scrollLeft(page);
      return value > 0 ? value : null;
    });
    const activeAfter = await page.evaluate(() => window.__tmuxWeb.api.activePanel?.params?.session);
    assert.equal(activeAfter, SESSIONS[0], 'the swipe did not activate another tab');
    assert.ok(after > before, `scrollLeft grew (${before} -> ${after})`);
  });
});
