/**
 * Versioned asset URLs and the self-reload after an update (CONTRACT §7.3, §7.1 "Updates").
 *
 * The page loads every module and stylesheet from `/v/<build>/…`, so a cache keyed by URL can
 * never hand it old code. An open page whose events socket comes back after a drop asks
 * `/api/info` for the build; a different build than its own `<meta name="tmux-web-build">`
 * reloads it (once per target build per minute). A restart of the same binary reports the
 * same build, so nothing reloads. The "other build" is faked by rewriting the page's own
 * `/api/info` answers; the server restart is the real reconnect trigger.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { TEST, useEnv } from '../lib/suite.js';
import { sleep, staysFalse, waitFor } from '../lib/wait.js';

const FAKE_BUILD = 'ffffffffffff';

/** Counts the page's /api/info requests and full loads. */
function watch(page) {
  const seen = { info: 0, loads: 0 };
  page.on('request', (request) => {
    if (new URL(request.url()).pathname.endsWith('/api/info')) seen.info += 1;
  });
  page.on('load', () => {
    seen.loads += 1;
  });
  return seen;
}

describe('versioned assets and update reload', () => {
  const ctx = useEnv('asset-versioning');

  async function restartServer() {
    const { env } = ctx;
    const listen = env.server.address;
    await env.server.stop();
    await env.server.start({ listen });
  }

  const marker = (page) => page.evaluate(() => window.__marker ?? null);

  it('loads the page assets from /v/<build>/ and serves the page uncached', TEST, async () => {
    const { env } = ctx;
    const info = (await env.api('GET', '/api/info')).json;
    assert.match(info.build, /^[0-9a-f]{12}$/);
    const page = await env.freshPage();
    assert.equal(await page.evaluate(() => document.querySelector('meta[name="tmux-web-build"]')?.content), info.build);
    const paths = await page.evaluate(() => performance.getEntriesByType('resource').map((entry) => new URL(entry.name).pathname));
    const assets = paths.filter((path) => /\.(js|mjs|css)$/.test(path));
    assert.ok(assets.includes(`/v/${info.build}/js/main.js`), `main.js is versioned: ${assets}`);
    assert.ok(assets.includes(`/v/${info.build}/style.css`), 'the stylesheet is versioned');
    assert.ok(assets.length > 5, 'modules were loaded');
    assert.deepEqual(
      assets.filter((path) => !path.startsWith(`/v/${info.build}/`)),
      [],
      'no asset bypasses the versioned prefix',
    );
    const root = await fetch(`${env.url}/`);
    assert.equal(root.headers.get('cache-control'), 'no-store');
    assert.deepEqual(page.__errors, []);
  });

  it('reloads once when the server reports another build after a reconnect', TEST, async () => {
    const { env } = ctx;
    const page = await env.freshPage({
      beforeOpen: (p) =>
        p.route('**/api/info', async (route) => {
          const response = await route.fetch();
          const body = await response.json();
          await route.fulfill({ response, json: { ...body, build: FAKE_BUILD } });
        }),
    });
    const seen = watch(page);
    await page.evaluate(() => {
      window.__marker = 'before';
    });

    await restartServer();
    await waitFor('the page to reload', async () => (await marker(page)) === null, { timeout: 20_000 });
    await page.waitForFunction(() => window.__tmuxWeb !== undefined, undefined, { timeout: 15_000 });
    await page.evaluate(() => window.__tmuxWeb.ready);
    assert.equal(seen.loads, 1, 'exactly one reload');
    assert.ok(await page.evaluate(() => sessionStorage.getItem('tmux-web-reloaded-for')?.includes('ffffffffffff')), 'the guard remembers the target');

    // The same fake build again, a minute has not passed: no second reload.
    await page.evaluate(() => {
      window.__marker = 'second';
    });
    const infoBefore = seen.info;
    await restartServer();
    await waitFor('the page to ask for the build again', () => seen.info > infoBefore, { timeout: 20_000 });
    await staysFalse('a second reload for the same build', async () => (await marker(page)) === null, { duration: 2500 });
    assert.equal(seen.loads, 1);
  });

  it('does not reload when the build is unchanged after a reconnect', TEST, async () => {
    const { env } = ctx;
    const page = await env.freshPage();
    const seen = watch(page);
    await page.evaluate(() => {
      window.__marker = 'kept';
    });
    await restartServer();
    await waitFor('the page to ask for the build', () => seen.info > 0, { timeout: 20_000 });
    await sleep(200);
    await staysFalse('a reload for an unchanged build', async () => (await marker(page)) !== 'kept', { duration: 2500 });
    assert.equal(seen.loads, 0);
  });

  it('does not reload when the page does not know its build', TEST, async () => {
    const { env } = ctx;
    const page = await env.freshPage({
      beforeOpen: async (p) => {
        await p.route('**/api/info', async (route) => {
          const response = await route.fetch();
          await route.fulfill({ response, json: { ...(await response.json()), build: FAKE_BUILD } });
        });
        await p.route((url) => url.pathname === '/', async (route) => {
          const response = await route.fetch();
          const html = (await response.text()).replace(/<meta name="tmux-web-build"[^>]*>/, '');
          await route.fulfill({ response, body: html });
        });
      },
    });
    assert.equal(await page.evaluate(() => document.querySelector('meta[name="tmux-web-build"]')), null);
    const seen = watch(page);
    await page.evaluate(() => {
      window.__marker = 'kept';
    });
    await restartServer();
    await sleep(4000);
    assert.equal(await marker(page), 'kept');
    assert.equal(seen.loads, 0);
  });
});
