// Real-browser tests of the INSTALLED extension: `npm run test:installed`, or double-click
// dev/run-installed-tests.cmd.
//
// Everything else in this project tests decision logic in Node or the UI against a stubbed
// chrome.* API. Neither proves the extension does the right thing once Chrome loads it. This
// launches Chrome for Testing with the unpacked extension in a throwaway profile, drives the
// real pages over the DevTools protocol, and reads back from Chrome what was actually
// deleted. Branded Chrome ignores --load-extension, hence Chrome for Testing.
//
// Nothing here touches a real profile or a real account. Every cookie is created by the test
// in a temporary profile that is deleted afterwards. The only website loaded is example.com,
// the domain reserved for documentation and testing, which the built-in diagnostics open to
// prove script injection works; no made-up session is ever sent to a real site.

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ROOT = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const CACHE = join(ROOT, 'dev', '.cache', 'browsers', 'chrome');
const PORT = 9400 + Math.floor(Math.random() * 400);

let passed = 0;
let failed = 0;
/** @param {boolean} ok @param {string} name @param {unknown} [detail] */
function check(ok, name, detail) {
  if (ok) passed += 1;
  else failed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || detail === undefined ? '' : `\n      got: ${JSON.stringify(detail)}`}`);
}

function findChrome() {
  if (process.env.CHROME_FOR_TESTING && existsSync(process.env.CHROME_FOR_TESTING)) return process.env.CHROME_FOR_TESTING;
  if (!existsSync(CACHE)) return null;
  const builds = readdirSync(CACHE).filter((name) => name.startsWith('win64-')).sort().reverse();
  for (const build of builds) {
    const exe = join(CACHE, build, 'chrome-win64', 'chrome.exe');
    if (existsSync(exe)) return exe;
  }
  return null;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Minimal DevTools-protocol client over Node's built-in WebSocket. */
class Cdp {
  /** @param {string} url */
  static async connect(url) {
    const cdp = new Cdp();
    cdp.ws = new WebSocket(url);
    cdp.next = 0;
    cdp.pending = new Map();
    /** @type {Array<{ method: string, params: any, sessionId?: string }>} */
    cdp.events = [];
    cdp.ws.addEventListener('message', (event) => {
      const message = JSON.parse(String(event.data));
      if (message.method) cdp.events.push({ method: message.method, params: message.params, sessionId: message.sessionId });
      const waiter = message.id !== undefined && cdp.pending.get(message.id);
      if (!waiter) return;
      cdp.pending.delete(message.id);
      clearTimeout(waiter.timer);
      if (message.error) waiter.reject(new Error(`${message.error.message} (${message.error.code})`));
      else waiter.resolve(message.result);
    });
    await new Promise((resolve, reject) => {
      cdp.ws.addEventListener('open', resolve, { once: true });
      cdp.ws.addEventListener('error', () => reject(new Error('could not connect to Chrome')), { once: true });
    });
    return cdp;
  }

  /** @param {string} method @param {object} [params] @param {string} [sessionId] */
  send(method, params = {}, sessionId) {
    const id = ++this.next;
    this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    return new Promise((resolve, reject) => {
      // Cleared on reply. Left armed, every call held the process open for two minutes
      // after the tests had finished, so a run that took twenty seconds appeared to hang.
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(`${method} timed out`));
      }, 120000);
      this.pending.set(id, { resolve, reject, timer });
    });
  }

  close() {
    this.ws.close();
  }
}

async function until(predicate, what, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  for (;;) {
    // A page that is mid-navigation throws rather than answering. That means "not yet",
    // not "failed": only a deadline turns it into a failure.
    try {
      const value = await predicate();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${what}${lastError ? ` (last error: ${lastError.message})` : ''}`);
    }
    await sleep(200);
  }
}

/** Evaluate in a page and return the value, awaiting promises. */
async function evaluate(cdp, sessionId, expression) {
  const result = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
  }
  return result.result.value;
}

/** Open an extension page in a new tab and attach to it. */
async function openPage(cdp, url) {
  const { targetId } = await cdp.send('Target.createTarget', { url });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  // A new tab briefly holds about:blank, whose readyState is already "complete". Checking
  // readyState alone raced against that blank document and failed one run in three.
  await until(() => evaluate(cdp, sessionId,
    `location.href === ${JSON.stringify(url)} && document.readyState === 'complete'`), `${url} to load`);
  return { targetId, sessionId };
}

const message = (body) => `chrome.runtime.sendMessage(${JSON.stringify(body)})`;

/**
 * Open an extension page with error reporting switched on BEFORE it loads, so a failure
 * during load — a blocked script, a missing import, a CSP violation — is caught rather than
 * missed. The local previews run without the extension's CSP and packaged paths, which is
 * exactly the class of error only an installed page can show.
 */
async function openWatched(cdp, url) {
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  await cdp.send('Runtime.enable', {}, sessionId);
  await cdp.send('Log.enable', {}, sessionId);
  await cdp.send('Page.enable', {}, sessionId);
  await cdp.send('Page.navigate', { url }, sessionId);
  await until(() => evaluate(cdp, sessionId,
    `location.href === ${JSON.stringify(url)} && document.readyState === 'complete'`), `${url} to load`);
  return { targetId, sessionId };
}

/** Errors a page has reported so far: uncaught exceptions, console.error, browser log errors. */
function pageErrors(cdp, sessionId) {
  return cdp.events.filter((e) => e.sessionId === sessionId).flatMap((e) => {
    if (e.method === 'Runtime.exceptionThrown') {
      return [e.params.exceptionDetails?.exception?.description ?? e.params.exceptionDetails?.text ?? 'exception'];
    }
    if (e.method === 'Runtime.consoleAPICalled' && e.params.type === 'error') {
      return [e.params.args?.map((a) => a.value ?? a.description).join(' ') ?? 'console.error'];
    }
    if (e.method === 'Log.entryAdded' && e.params.entry?.level === 'error') return [e.params.entry.text];
    return [];
  }).map((text) => String(text).split(String.fromCharCode(10))[0].slice(0, 200));
}

// Fictional sessions on real-looking domains, created only inside the throwaway profile.
// Names are what a real sign-in sets, so the extension's own discovery has to find them.
const TOKEN = 'x'.repeat(40);
const inAnHour = Math.floor(Date.now() / 1000) + 3600;
const session = (domain, name = 'sessionid') => ({
  name, value: TOKEN, domain: `.${domain}`, path: '/', secure: true, httpOnly: true, sameSite: 'Lax', expires: inAnHour
});
const SEEDED = [
  session('riotgames.com'),
  session('discord.com', '__Secure-session'), // marked Keep below, through the setup page
  session('chase.com'),
  session('netflix.com'), // medium risk: not in the setup list, still cleared by the emergency clear
  // Analytics only: script-readable, not session-looking. Must be left alone.
  { name: '_ga', value: 'GA1.2.123.456', domain: '.somenewssite.com', path: '/', secure: true, httpOnly: false, sameSite: 'Lax', expires: inAnHour }
];

async function run() {
  const chrome = findChrome();
  if (!chrome) {
    console.log('Chrome for Testing was not found. Install it with:');
    console.log('  npx @puppeteer/browsers install chrome@stable --path dev/.cache/browsers');
    process.exitCode = 2;
    return;
  }

  const profile = mkdtempSync(join(tmpdir(), 'session-sentinel-installed-'));
  const child = spawn(chrome, [
    '--headless=new',
    `--user-data-dir=${profile}`,
    `--remote-debugging-port=${PORT}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    `--load-extension=${ROOT}`,
    'about:blank'
  ], { stdio: 'ignore' });

  let cdp;
  try {
    const version = await until(async () => {
      try { return await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json(); } catch { return null; }
    }, 'Chrome to start');
    console.log(`${version.Browser} (Chrome for Testing), throwaway profile\n`);
    cdp = await Cdp.connect(version.webSocketDebuggerUrl);

    // --- install -------------------------------------------------------------------
    const worker = await until(async () => (await cdp.send('Target.getTargets')).targetInfos
      .find((t) => t.type === 'service_worker' && t.url.endsWith('/src/background/service-worker.js')), 'the extension service worker');
    const extensionId = new URL(worker.url).host;
    check(Boolean(extensionId), 'The unpacked extension loads and its service worker starts');
    const welcomeTarget = await until(async () => (await cdp.send('Target.getTargets')).targetInfos
      .find((t) => t.type === 'page' && t.url.startsWith(`chrome-extension://${extensionId}/src/ui/welcome.html`)), 'the setup page');
    check(Boolean(welcomeTarget), 'The setup page opens by itself on install');

    // --- seed a profile that has been used -------------------------------------------
    await cdp.send('Storage.setCookies', { cookies: SEEDED });
    const { sessionId: welcome } = await cdp.send('Target.attachToTarget', { targetId: welcomeTarget.targetId, flatten: true });
    await evaluate(cdp, welcome, `location.reload()`).catch(() => {});
    await until(() => evaluate(cdp, welcome, `document.readyState === 'complete' && /\\d+ site/.test(document.getElementById('emergency-scope')?.textContent ?? '')`), 'the setup page to count the seeded sites');
    const scopeBefore = await evaluate(cdp, welcome, `document.getElementById('emergency-scope').textContent`);
    check(/^Deletes cookies and site data for 4 sites with a session here/.test(scopeBefore),
      'The setup page counts every site with a session cookie, and not the analytics-only one', scopeBefore);

    // --- the popup on a fresh install --------------------------------------------------
    const { sessionId: popup } = await openPage(cdp, `chrome-extension://${extensionId}/src/ui/popup.html`);
    await until(() => evaluate(cdp, popup, `!!document.getElementById('home-scope') && !document.getElementById('home-scope').textContent.startsWith('Finding')`), 'the popup to load');
    const home = await evaluate(cdp, popup, `({
      disabled: document.getElementById('logout-all').disabled,
      scope: document.getElementById('home-scope').textContent,
      entry: !!document.getElementById('open-emergency')
    })`);
    check(home.disabled && /^0 confirmed accounts · \d+ candidates?$/.test(home.scope) && home.entry,
      'On a fresh install the account button is disabled, candidates are counted, and the compromise path is offered', home);

    // --- Senti's bubbles, pressed with a real mouse -----------------------------------------
    // The page fixtures call .click(), which never holds a button down, so only real input
    // catches a press style that moves a bubble out from under the pointer before release.
    const centre = (selector) => evaluate(cdp, popup, `(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })()`);
    const mouse = (type, [x, y]) => cdp.send('Input.dispatchMouseEvent', { type, x, y, button: type === 'mouseMoved' ? 'none' : 'left', clickCount: type === 'mouseMoved' ? 0 : 1 }, popup);
    // Each press starts from a freshly opened popup, as it does for a person.
    const pressBubble = async (id) => {
      await evaluate(cdp, popup, `location.reload()`).catch(() => {});
      await until(() => evaluate(cdp, popup, `document.readyState === 'complete' && document.body.dataset.greeting === 'true' && !/look around/.test(document.getElementById('greeting-line').textContent)`), 'the popup to reopen on Senti');
      await mouse('mouseMoved', [2, 2]);
      const buddy = await centre('#greeting-buddy');
      await mouse('mouseMoved', buddy);
      // Wait for the bubble to settle on the ring, well away from Senti.
      let at = buddy;
      await until(async () => {
        const before = await centre(`#${id} .pet-tab-icon`);
        await new Promise((resolve) => setTimeout(resolve, 150));
        at = await centre(`#${id} .pet-tab-icon`);
        return Math.hypot(at[0] - buddy[0], at[1] - buddy[1]) > 90 && Math.hypot(at[0] - before[0], at[1] - before[1]) < 0.5;
      }, `the ${id} bubble to spring out onto the ring`);
      await mouse('mouseMoved', at);
      await mouse('mousePressed', at);
      await new Promise((resolve) => setTimeout(resolve, 120));
      await mouse('mouseReleased', at);
    };
    for (const [id, view] of [['pet-accounts', 'accounts'], ['pet-activity', 'activity']]) {
      await pressBubble(id);
      const opened = await until(() => evaluate(cdp, popup, `document.body.dataset.greeting === 'false' ? document.body.dataset.view : null`), `the ${view} bubble to open its tab`, 4000).catch(() => null);
      check(opened === view, `Pressing the ${view} bubble with a real mouse opens the ${view} tab`, opened);
    }
    await pressBubble('pet-settings');
    const optionsTab = await until(async () => (await cdp.send('Target.getTargets')).targetInfos
      .find((target) => target.type === 'page' && target.url.startsWith(`chrome-extension://${extensionId}/src/ui/options.html`)), 'the settings page to open', 4000).catch(() => null);
    check(!!optionsTab, 'Pressing the Settings bubble with a real mouse opens the settings page', optionsTab?.url ?? null);
    if (optionsTab) await cdp.send('Target.closeTarget', { targetId: optionsTab.targetId }).catch(() => {});

    // --- Keep is honoured, set the way a person sets it ------------------------------------
    const unticked = await evaluate(cdp, welcome, `(() => {
      const box = document.querySelector('label[title="Untick to stay signed in to discord.com"] input');
      if (!box) return false;
      box.click();
      return true;
    })()`);
    check(unticked, 'The setup page lists discord.com with a Keep checkbox');
    await until(() => evaluate(cdp, welcome, `/1 site you chose to keep below will be skipped/.test(document.getElementById('emergency-scope').textContent)`), 'the Keep choice to show in the count')
      .then(() => check(true, 'Unticking a site updates the setup page count'))
      .catch((error) => check(false, 'Unticking a site updates the setup page count', error.message));

    // --- the emergency clear, before setup is finished -----------------------------------
    const settings = await evaluate(cdp, welcome, message({ type: 'getSettings' }));
    check(settings.onboarded === false, 'Setup has not been finished, so the setup gate is still closed', settings.onboarded);

    await evaluate(cdp, welcome, `document.getElementById('emergency-clear').click()`);
    const result = await until(() => evaluate(cdp, welcome,
      `document.getElementById('emergency-clear').dataset.state === 'done' ? document.getElementById('emergency-result').textContent : null`), 'the clear to finish', 60000);
    check(/^Cleared 3 sites in this browser\./.test(result), 'Clear this browser works straight after install, before setup', result);
    const header = await evaluate(cdp, welcome, `document.getElementById('welcome-state').textContent`);
    check(/^This browser was cleared/.test(header), 'The setup page header stops claiming nothing was cleared', header);

    // --- what Chrome actually deleted ---------------------------------------------------
    const { cookies } = await cdp.send('Storage.getCookies');
    const has = (domain, name) => cookies.some((c) => c.domain.replace(/^\./, '') === domain && c.name === name);
    check(!has('riotgames.com', 'sessionid') && !has('chase.com', 'sessionid') && !has('netflix.com', 'sessionid'),
      'Chrome confirms the session cookies of every non-kept site are gone, low-risk ones included',
      cookies.map((c) => `${c.domain}:${c.name}`));
    check(has('discord.com', '__Secure-session'), 'The site marked Keep keeps its session cookie');
    check(has('somenewssite.com', '_ga'), 'A site with no session cookie is not touched');

    // --- what the report claims --------------------------------------------------------
    const overview = await evaluate(cdp, popup, message({ type: 'getOverview' }));
    const report = overview.lastReport ?? {};
    check(report.trigger === 'emergency' && report.status === 'complete', 'The run is recorded as the emergency clear', { trigger: report.trigger, status: report.status });
    check((report.sites ?? []).every((s) => s.outcome === 'cleared' && s.serverAction === 'notAttempted'),
      'Every site is reported as cleared locally, with no website contacted', report.sites?.map((s) => [s.domain, s.outcome, s.serverAction]));
    check((report.skipped ?? []).some((s) => s.domain === 'discord.com' && s.why === 'on your ignore list'), 'The kept site is reported as skipped, with the reason');
    check(!/revoked|signed out/i.test(JSON.stringify(report.sites ?? [])), 'Nothing in the report claims a revocation or a sign-out');

    // --- §D: the account button acts on confirmed accounts only -------------------------
    // Website sign-out is switched off first, so the run stays local and no real site is
    // contacted with the made-up session. Scope is what is under test, not website logout.
    await evaluate(cdp, popup, message({ type: 'updateSettings', patch: { serverLogout: { enabled: false, minTier: 'high', timeoutMs: 20000 } } }));

    // A first scan records what each site already had. A cookie appearing AFTER that is a
    // sign-in the extension watched happen — the same evidence a real login produces.
    await cdp.send('Storage.setCookies', { cookies: [session('github.com', '_gh_sess'), session('gitlab.com', '_gitlab_session')] });
    await evaluate(cdp, popup, message({ type: 'getOverview' }));
    await cdp.send('Storage.setCookies', { cookies: [session('github.com', 'user_session')] });
    const scoped = await until(async () => {
      const view = await evaluate(cdp, popup, message({ type: 'getOverview' }));
      return view.relevance?.confirmed?.includes('github.com') ? view : null;
    }, 'github.com to be confirmed by the new sign-in cookie');
    check(scoped.relevance.confirmed.includes('github.com') && !scoped.relevance.confirmed.includes('gitlab.com'),
      'A cookie that appears after first sight confirms the account; one present from the start does not',
      scoped.relevance);

    const bulk = await evaluate(cdp, popup, message({ type: 'runNow' }));
    const touched = (bulk.sites ?? []).map((s) => s.domain);
    check(touched.includes('github.com') && !touched.includes('gitlab.com'),
      'The account button processes the confirmed account and leaves the unconfirmed candidate alone', touched);
    const after = (await cdp.send('Storage.getCookies')).cookies;
    const kept = (domain, name) => after.some((c) => c.domain.replace(/^\./, '') === domain && c.name === name);
    check(!kept('github.com', 'user_session') && kept('gitlab.com', '_gitlab_session'),
      'Chrome confirms only the confirmed account was cleared');

    // --- every page loads cleanly as an installed extension page --------------------------
    // The previews run on a local server without the extension's CSP or packaged paths, so
    // an error that only an installed page can produce would pass everything else.
    //
    // First, prove the detector can see errors at all. "No errors" from a detector that
    // cannot detect them is a pass that proves nothing, so a page is deliberately made to
    // throw and to violate the CSP, and both must be caught.
    {
      const { targetId, sessionId } = await openWatched(cdp, `chrome-extension://${extensionId}/src/ui/popup.html`);
      await evaluate(cdp, sessionId, `setTimeout(() => { throw new Error('canary-uncaught'); }, 0); 1`);
      await evaluate(cdp, sessionId, `(() => { const s = document.createElement('script'); s.textContent = 'window.canaryInline = 1'; document.head.append(s); return 1; })()`);
      await sleep(600);
      const seen = pageErrors(cdp, sessionId);
      check(seen.some((e) => /canary-uncaught/.test(e)) && seen.some((e) => /Content Security Policy|inline script/i.test(e)),
        'The page-error detector catches both an uncaught exception and a CSP violation', seen);
      await cdp.send('Target.closeTarget', { targetId });
    }

    for (const page of ['popup', 'options', 'welcome', 'recovery', 'diagnostics']) {
      const url = `chrome-extension://${extensionId}/src/ui/${page}.html`;
      const { targetId, sessionId } = await openWatched(cdp, url);
      await sleep(1500); // let async rendering and the first worker round-trip finish
      const errors = pageErrors(cdp, sessionId);
      check(errors.length === 0, `The ${page} page loads with no errors, CSP violations or failed resources`, errors);
      if (page !== 'diagnostics') await cdp.send('Target.closeTarget', { targetId });

      // --- and the built-in diagnostics pass against the real APIs -----------------------
      if (page === 'diagnostics') {
        await evaluate(cdp, sessionId, `document.getElementById('run').click()`);
        // The summary updates after every check, so it is only final once the Run button is
        // enabled again. Reading it earlier caught "1 passed" mid-run and reported a pass.
        const summary = await until(() => evaluate(cdp, sessionId,
          `!document.getElementById('run').disabled && /^\\d+ passed, \\d+ failed, \\d+ skipped$/.test(document.getElementById('summary').textContent)
            ? document.getElementById('summary').textContent : null`),
        'diagnostics to finish', 90000);
        const rows = await evaluate(cdp, sessionId, `[...document.querySelectorAll('#results tr')]
          .map((row) => row.textContent.replace(/\\s+/g, ' ').trim())`);
        const counts = summary.match(/^(\d+) passed, (\d+) failed, (\d+) skipped$/).slice(1).map(Number);
        check(counts[1] === 0 && counts[0] >= 14 && counts[0] + counts[1] + counts[2] === rows.length,
          `Built-in diagnostics pass in the installed extension (${summary})`,
          rows.filter((text) => !text.startsWith('✓')));
        // A skip is not a failure, but it should never be silent: say which and why.
        const skips = await evaluate(cdp, sessionId, `[...document.querySelectorAll('#results tr')]
          .filter((row) => row.cells[0]?.textContent === '–')
          .map((row) => [...row.cells].slice(1).map((cell) => cell.textContent.trim()).join(': '))`);
        for (const skip of skips) console.log(`      note: diagnostics skipped ${skip}`);
        const runErrors = pageErrors(cdp, sessionId);
        check(runErrors.length === 0, 'Running diagnostics raises no page errors', runErrors);
        await cdp.send('Target.closeTarget', { targetId });
      }
    }
  } finally {
    cdp?.close();
    // Chrome spawns a process tree; kill all of it, then remove the throwaway profile.
    if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    else child.kill('SIGKILL');
    for (let attempt = 0; attempt < 10; attempt++) {
      try {
        rmSync(profile, { recursive: true, force: true });
        break;
      } catch {
        await sleep(300);
      }
    }
  }
}

try {
  await run();
} catch (error) {
  check(false, 'The installed-extension run completed', error instanceof Error ? error.message : String(error));
}
if (passed + failed) {
  console.log(`\n${passed} passed, ${failed} failed. Installed extension in Chrome for Testing; fictional sessions in a throwaway profile.`);
}
if (failed) process.exitCode = 1;
