// Emulates how Chrome for iOS injects Google Translate into a page, then
// compares two scenarios on a minimal pushState SPA:
//   once     : inject translate script once, then SPA-navigate N times
//   reinject : re-inject translate script between SPA navigations.
//              The trigger was originally assumed to be the navigation; on a
//              Chromium v160 simulator build it is actually re-translating in
//              the same document (e.g. "Show original" -> translate again),
//              which re-runs TranslateJavaScriptFeature::InjectTranslateScript
//              without checking whether the library is already loaded.
//              The injection itself is identical, so the result is the same.
//
// Injection mirrors Chromium sources:
//   components/translate/core/browser/translate_script.cc  (script assembly)
//   components/translate/ios/browser/resources/translate_ios.ts (callbacks)
//   components/translate/ios/browser/translate_controller.mm (OnLoadJavascript:
//     native fetch of el_main, then ExecuteJavaScript in the main frame)
//
// Usage: node repro.mjs [once|reinject|both] [navigations=5]
//   NO_REVERT=1    skip cr.googleTranslate.revert() before re-injection
//   STACK_LINES=N  print N lines of the first overflow stack (default 8)

import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { webkit, devices } from 'playwright';

const t0 = Date.now();
const log = (...a) => console.error(`[${((Date.now()-t0)/1000).toFixed(1)}s]`, ...a);
const here = path.dirname(fileURLToPath(import.meta.url));
const mode = process.argv[2] || 'both';
const navigations = Number(process.argv[3] || 5);

const ELEMENT_URL =
  'https://translate.googleapis.com/translate_a/element.js' +
  '?cb=cr.googleTranslate.onTranslateElementLoad' +
  '&clc=cr.googleTranslate.onLoadCSS' +
  '&jlc=cr.googleTranslate.onLoadJavascript' +
  '&hl=en';
const SECURITY_ORIGIN = 'https://translate.googleapis.com/';

// --- local site ------------------------------------------------------------
const html = await fs.readFile(path.join(here, 'site/index.html'));
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(html); // every path serves the SPA shell
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const origin = `http://127.0.0.1:${server.address().port}`;

// --- build the script Chrome injects (TranslateScript::OnScriptFetchComplete)
const translateJs = await fs.readFile(path.join(here, 'vendor/translate.js'), 'utf8');
const elementRes = await fetch(ELEMENT_URL, {
  headers: { 'Google-Translate-Element-Mode': 'library' },
});
if (!elementRes.ok) throw new Error(`element.js fetch failed: ${elementRes.status}`);
const elementJs = await elementRes.text();
const now = Date.now();
const translateScript =
  `var translateApiKey = '';\n` + // Chrome bakes its own API key here
  `var gtTimeInfo = {'fetchStart': ${now}, 'fetchEnd': ${now}};\n` +
  `var serverParams = '';\n` +
  `var securityOrigin = '${SECURITY_ORIGIN}';\n` +
  translateJs +
  `try { __gCrWeb.getRegisteredApi('translate').getFunction('installCallbacks')(); } catch (error) {};` +
  `try { ${elementJs}; } catch (error) { cr.googleTranslate.onTranslateElementError(error); };`;

// translate_ios.ts installCallbacks(), with the native bridge replaced by
// a Playwright binding.
const gcrwebStub = `
  window.__gCrWeb = {
    getRegisteredApi: () => ({
      getFunction: () => function installCallbacks() {
        cr.googleTranslate.readyCallback = () =>
          window.__native({ command: 'ready', errorCode: cr.googleTranslate.errorCode });
        cr.googleTranslate.resultCallback = () =>
          window.__native({ command: 'status', errorCode: cr.googleTranslate.errorCode });
        cr.googleTranslate.customJavaScriptLoader = (url) =>
          window.__native({ command: 'loadJavascript', url });
      },
    }),
  };`;

// --- run one scenario ------------------------------------------------------
async function run(scenario) {
  const browser = await webkit.launch();
  const context = await browser.newContext({ ...devices['iPhone 15'] });
  const page = await context.newPage();
  const errors = [];
  const elMainLoads = [];
  page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') log('console.' + m.type(), m.text().slice(0, 200)); });
  page.on('response', (r) => { if (/translate/.test(r.url()) && !/translate_http\/_\/js/.test(r.url())) log('net', r.status(), r.url().slice(0, 120)); });
  page.on('pageerror', (e) => { errors.push(e); if (errors.length <= 3) log('pageerror', e.message); });

  // TranslateController::OnLoadJavascript + OnScriptLoaded
  await page.exposeFunction('__native', async (msg) => {
    if (msg.command !== 'loadJavascript') return;
    elMainLoads.push(msg.url);
    log('loadJavascript', msg.url.slice(0, 90));
    const body = await (await fetch(msg.url)).text();
    await page.addScriptTag({ content: body }).catch((e) => log('el_main exec failed', e.message));
    log('el_main executed');
  });
  await page.addInitScript(gcrwebStub);

  const injectAndTranslate = async (first = false) => {
    log('inject');
    // TranslateJavaScriptFeature::InjectTranslateScript: revert, then execute
    if (!process.env.NO_REVERT) await page.evaluate(() => { try { cr.googleTranslate.revert(); } catch {} });
    await page.addScriptTag({ content: translateScript }).catch(() => {});
    await page
      .waitForFunction(() => window.cr?.googleTranslate?.libReady || window.cr?.googleTranslate?.error, null, { timeout: 15000 })
      .catch(() => {});
    // TranslateJavaScriptFeature::StartTranslation
    log('ready?', await page.evaluate(() => ({ r: window.cr?.googleTranslate?.libReady, e: window.cr?.googleTranslate?.errorCode })));
    await page.evaluate(() => { try { cr.googleTranslate.translate('ko', 'en'); } catch {} });
    log('translate called');
    await page.waitForTimeout(1500);
    log('h1 =', await page.evaluate(() => document.querySelector('h1')?.textContent), 'finished =', await page.evaluate(() => window.cr?.googleTranslate?.finished));
    await page.waitForTimeout(1500);
  };

  await page.goto(origin + '/');
  await injectAndTranslate(true);
  const paths = ['/a', '/b', '/'];
  for (let i = 0; i < navigations; i++) {
    log('navigate', i);
    await page.evaluate((p) => window.spaNavigate(p), paths[i % paths.length]);
    if (scenario === 'reinject') await injectAndTranslate();
    else await page.waitForTimeout(1500);
  }

  const lib = await page.evaluate(() => ({
    libReady: window.cr?.googleTranslate?.libReady,
    errorCode: window.cr?.googleTranslate?.errorCode,
  }));
  await browser.close();

  const overflow = errors.filter((e) => /call stack|recursion/i.test(e.message));
  console.log(`\n=== ${scenario} (${navigations} SPA navigations) ===`);
  console.log(`el_main loads      : ${elMainLoads.length}`);
  console.log(`library state      : ${JSON.stringify(lib)}`);
  console.log(`page errors        : ${errors.length}`);
  console.log(`stack overflow errs: ${overflow.length}`);
  if (overflow[0]) {
    console.log(`first overflow     : ${overflow[0].message}`);
    console.log((overflow[0].stack || '').split('\n').slice(0, Number(process.env.STACK_LINES || 8)).join('\n'));
  } else if (errors[0]) {
    console.log(`first error        : ${errors[0].message}`);
  }
  return overflow.length;
}

try {
  if (mode === 'once' || mode === 'both') await run('once');
  if (mode === 'reinject' || mode === 'both') await run('reinject');
} finally {
  server.close();
}
