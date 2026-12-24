// Run after edge-conformance.py in the disposable job. No browser traces or saved cookies.
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const base = process.env.B || '';
const wasmer = /^https:\/\/pf-wp-[a-z0-9]{5,16}\.wasmer\.app$/.test(base);
const fastedge = /^https:\/\/pagefeather-wasi-[a-f0-9]{12}(?:-[0-9]+)?\.fastedge\.app\/site$/.test(base);
const bad = new Set();
const assets = new Set();
let phase = 'guard';

async function run() {
  assert(process.env.CONFORMANCE === 'on' && process.env.THROWAWAY === '1');
  assert((wasmer || fastedge) && process.env.WP_USERNAME === (wasmer ? 'pagefeather' : 'fixture'));
  assert(process.env.WP_PASSWORD);
  const origin = new URL(base).origin;
  const browser = await chromium.launch({ executablePath: process.env.PF_CHROMIUM });
  try {
    const context = await browser.newContext({ serviceWorkers: 'block' });
    // Routing disables the HTTP cache. Reject redirects to other origins before submitting credentials.
    await context.route('**/*', route => new URL(route.request().url()).origin === origin
      ? route.continue() : route.abort());
    const page = await context.newPage();
    page.setDefaultTimeout(90000);
    phase = 'marker';
    const marker = await page.goto(base + '/?rest_route=/pf-conformance/v1/throwaway');
    const data = await marker.json();
    assert(marker.status() === 200 && data.throwaway === true && data.host === new URL(base).host);
    page.on('response', response => {
      const { pathname, origin: host } = new URL(response.url());
      if (host !== origin || pathname === '/favicon.ico') return;
      if (response.status() >= 400) bad.add(response.status() + ' ' + pathname);
      if (response.ok() && /\.(js|css)$/.test(pathname)) assets.add(pathname);
    });
    page.on('requestfailed', request => {
      const url = new URL(request.url());
      if (url.origin === origin && /\.(js|css)$/.test(url.pathname)
          && request.failure()?.errorText !== 'net::ERR_ABORTED') bad.add('failed ' + url.pathname);
    });
    phase = 'theme';
    assert((await page.goto(base + '/')).ok());
    assert([...assets].some(path => path.includes('/themes/twentytwentyone/')));
    phase = 'login';
    await page.goto(base + '/wp-login.php');
    await page.fill('#user_login', process.env.WP_USERNAME);
    await page.fill('#user_pass', process.env.WP_PASSWORD);
    await page.click('#wp-submit');
    await page.waitForSelector('#wpadminbar');
    phase = 'admin';
    // Record all four screens even if one is unavailable or redirects to login.
    for (const [name, selector] of [
      ['edit.php', '#posts-filter'],
      ['upload.php', 'body.upload-php'],
      ['profile.php', '#your-profile'],
      ['options-general.php', '#timezone_string'],
    ]) {
      const url = base + '/wp-admin/' + name;
      const response = await page.goto(url);
      if (!response?.ok() || page.url() !== url || !await page.locator(selector).count()) {
        bad.add('unavailable ' + name);
      }
    }
    assert.equal(bad.size, 0);
    phase = 'editor';
    const editor = await page.goto(base + '/wp-admin/post-new.php');
    assert(editor.ok());
    await page.locator('.editor-post-title, .editor-post-title__input, .edit-post-visual-editor, .editor-visual-editor').first().waitFor();
    await page.waitForFunction(() => !!window.wp?.data?.select('core/editor')?.getCurrentPostId());
    assert([...assets].some(path => path.includes('/wp-includes/js/dist/editor.')));
    assert([...assets].some(path => path.includes('/wp-admin/css/')));
    phase = 'draft';
    // Read through a fresh HTTP request, independent of the editor's local store.
    const persisted = await page.evaluate(async () => {
      const id = window.wp.data.select('core/editor').getCurrentPostId();
      const path = '/wp/v2/posts/' + id;
      const title = 'Rehearsal ' + id;
      const saved = await window.wp.apiFetch({ path, method: 'POST', data: { title, status: 'draft' } });
      const read = await window.wp.apiFetch({ path: path + '?context=edit' });
      return saved.id === id && read.status === 'draft' && read.title.raw === title;
    });
    assert(persisted);
    assert.equal(bad.size, 0);
    phase = 'passed';
  } finally {
    console.log(JSON.stringify({ edge: wasmer ? 'wasmer' : 'fastedge', phase, assets: assets.size,
      errors: [...bad].slice(0, 15), upstream: null }));
    await browser.close();
  }
}
run().catch(error => {
  console.error('Browser rehearsal failed at ' + phase + ' (' + error.name + ')');
  process.exitCode = 1;
});
