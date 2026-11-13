const assert = require('node:assert/strict');
const { readFileSync, existsSync } = require('node:fs');
const { join } = require('node:path');
const { runInNewContext } = require('node:vm');

// Inspect the real production worker, rather than just the source configuration.
const output = join(__dirname, '../.svelte-kit/output');
let entries;
let fallback;
let navigationRoute;
const workbox = {
  clientsClaim() {},
  precacheAndRoute(manifest) { entries = manifest; },
  cleanupOutdatedCaches() {},
  createHandlerBoundToURL(url) { fallback = url; return url; },
  NavigationRoute: class { constructor(handler) { this.handler = handler; } },
  registerRoute(route) { navigationRoute = route; }
};

runInNewContext(readFileSync(join(output, 'client/sw.js'), 'utf8'), {
  self: { define: true, skipWaiting() {} },
  define(_dependencies, factory) { factory(workbox); }
});

assert.equal(fallback, '/', 'Offline navigation must open the app shell');
assert.equal(navigationRoute?.handler, fallback, 'The worker must register offline navigation');
assert.ok(entries?.some((entry) => entry.url === '/' && entry.revision),
  'The offline shell / is missing from the precache. An installed app cannot reopen offline.');

const shell = readFileSync(join(output, 'prerendered/pages/index.html'), 'utf8');
assert.ok(shell.includes('/_app/immutable/entry/start.'), 'The offline HTML must boot SvelteKit');
assert.ok(/<link rel="manifest" href="\/manifest\.webmanifest"/.test(shell),
  'The app shell must expose the installation manifest');
const urls = new Set(entries.map((entry) => entry.url.replace(/^\//, '')));
const scripts = shell.matchAll(/((?:\.\/|\/)_app\/immutable\/[^"'\s<>]+\.(?:js|css))/g);
let checked = 0;
for (const [, reference] of scripts) {
  const asset = new URL(reference, 'https://farm.test/').pathname.slice(1);
  for (const path of ['/herd', '/animals/example', '/reports/weight']) {
    assert.equal(new URL(reference, `https://farm.test${path}`).pathname, `/${asset}`,
      `Offline bootstrap must resolve from deep links too: ${reference} at ${path}`);
  }
  assert.ok(urls.has(asset), `Offline bootstrap asset is missing from the precache: ${asset}`);
  checked++;
}
assert.ok(checked > 0, 'No bootstrap assets found in the offline HTML');
for (const entry of entries) {
  if (entry.url === '/') continue;
  assert.ok(existsSync(join(output, 'client', entry.url.replace(/^\//, ''))),
    `Precached asset does not exist in the client build: ${entry.url}`);
}
console.log(`Offline build verified: / and ${entries.length - 1} assets are precached.`);
