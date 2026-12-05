/**
 * First-run screen.
 *
 * Its job is consent, not decoration. Until `onboarded` is set, `buildPlan` refuses every
 * automatic trigger, so this page is the only thing standing between a fresh install and
 * an unexplained sign-out of someone's bank at the next browser close.
 *
 * It shows the sites that will actually be affected - read from the real cookie jar, not
 * described in the abstract - and lets the user exempt any of them before anything runs.
 */

import { atLeast } from '../core/risk.js';
import { progressDetail, runProgress } from './popup-view.js';

/** @type {any} */
let overview = null;

/**
 * @param {any} message
 * @returns {Promise<any>}
 */
function send(message) {
  return chrome.runtime.sendMessage(message);
}

/**
 * @param {string} id
 * @returns {HTMLElement}
 */
function byId(id) {
  const node = document.getElementById(id);
  if (!node) throw new Error(`missing element #${id}`);
  return node;
}

async function load() {
  overview = await send({ type: 'getOverview' });
  render();
}

function render() {
  const list = byId('affected');
  const settings = overview.settings;
  renderEmergencyScope();

  // Only the sites the default triggers would actually touch. Listing everything with a
  // cookie would bury the ones that matter and overstate what the extension does.
  const floor = settings.onBrowserClose.minTier;
  const affected = overview.sites.filter((/** @type {any} */ s) => atLeast(s.tier, floor));

  byId('affected-empty').hidden = affected.length > 0;
  list.replaceChildren();

  for (const site of affected) {
    const row = document.createElement('li');
    if (site.mode === 'ignored') row.classList.add('kept');

    const badge = document.createElement('span');
    badge.className = `badge ${site.tier}`;
    badge.textContent = site.tier;
    badge.title = site.tierReason;

    const name = document.createElement('span');
    name.className = 'site-name';
    name.textContent = site.domain;

    // Checked means "clear this", so unticking is the exemption. Phrased positively
    // because the list is headed "sites this will affect".
    const label = document.createElement('label');
    label.className = 'keep';
    label.title = `Untick to stay signed in to ${site.domain}`;

    const box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = site.mode !== 'ignored';
    box.addEventListener('change', async () => {
      await send({
        type: 'setSiteOverride',
        domain: site.domain,
        override: box.checked ? null : { mode: 'ignored' }
      });
      await load();
    });

    const text = document.createElement('span');
    text.textContent = box.checked ? 'Clear' : 'Keep signed in';

    label.append(box, text);
    row.append(badge, name, label);
    list.append(row);
  }
}

/**
 * @param {boolean} automatic
 */
async function finish(automatic) {
  await send({
    type: 'updateSettings',
    patch: automatic
      ? { onboarded: true, enabled: true }
      : {
          onboarded: true,
          enabled: true,
          onBrowserClose: { ...overview.settings.onBrowserClose, enabled: false },
          onIdle: { ...overview.settings.onIdle, enabled: false },
          onLock: { ...overview.settings.onLock, enabled: false }
        }
  });

  byId('finish-note').textContent = automatic
    ? 'Automatic protection is on. You can change or pause it any time from the popup.'
    : 'Automatic triggers are off. Use the toolbar to attempt sign-out or clear local data, and turn schedules on later in settings.';
  /** @type {HTMLButtonElement} */ (byId('finish')).disabled = true;
  /** @type {HTMLButtonElement} */ (byId('manual-only')).disabled = true;
}

byId('finish').addEventListener('click', () => finish(true));
byId('manual-only').addEventListener('click', () => finish(false));

/**
 * The compromise path, at the top of the first page anyone sees.
 *
 * Plenty of people install a tool like this because something has already happened. For
 * them, a page about schedules and thresholds is in the way. This clears every site with
 * session-looking cookies (Keep sites excepted) without finishing setup, and claims only
 * that this browser's copies were deleted.
 */
function renderEmergencyScope() {
  const sites = Array.isArray(overview?.sites) ? overview.sites : [];
  const reachable = sites.filter((site) => site?.mode !== 'ignored').length;
  const kept = sites.length - reachable;
  const keptNote = kept ? ` ${kept} ${kept === 1 ? 'site' : 'sites'} you chose to keep below will be skipped.` : '';
  const button = /** @type {HTMLButtonElement} */ (byId('emergency-clear'));

  if (reachable === 0) {
    byId('emergency-scope').textContent = `No site in this browser has session cookies to clear right now.${keptNote}`;
    button.disabled = true;
    return;
  }
  byId('emergency-scope').textContent =
    `Deletes cookies and site data for ${reachable} ${reachable === 1 ? 'site' : 'sites'} with a session here, ` +
    `so this browser is signed out of them.${keptNote}`;
  if (button.dataset.state !== 'done' && button.dataset.state !== 'working') button.disabled = false;
}

byId('emergency-clear').addEventListener('click', async () => {
  const button = /** @type {HTMLButtonElement} */ (byId('emergency-clear'));
  const result = byId('emergency-result');
  button.disabled = true;
  button.dataset.state = 'working';
  button.textContent = 'Clearing…';
  result.textContent = 'Clearing this browser…';

  // A real count from the run journal while it works; a whole browser can take a minute.
  const progressPoll = setInterval(async () => {
    try {
      const progress = runProgress((await send({ type: 'getOverview' }))?.lastReport);
      if (progress && button.dataset.state === 'working') result.textContent = `Clearing this browser… ${progressDetail(progress, 'page')}`;
    } catch {
      // Progress is a courtesy; the result still arrives when the run ends.
    }
  }, 1000);

  try {
    const report = await send({ type: 'clearAllLocal' });
    if (report?.error) throw new Error(report.error);

    const cleared = (report?.sites ?? []).filter((site) => site.outcome === 'cleared').length;
    const failed = (report?.sites ?? []).length - cleared;
    button.dataset.state = 'done';
    button.textContent = 'Browser cleared';
    // The header promised nothing had been cleared. Leaving it would contradict the result
    // directly beneath it.
    byId('welcome-state').textContent = cleared
      ? 'This browser was cleared. Nothing else happens automatically until you finish this page.'
      : 'Nothing was cleared. Nothing happens automatically until you finish this page.';
    // Step one done is exactly when people stop, so the result is mostly about step two.
    result.textContent = failed
      ? `Cleared ${cleared} ${cleared === 1 ? 'site' : 'sites'}; ${failed} could not be fully cleared — the popup's Activity tab lists them. Next: open the recovery steps.`
      : `Cleared ${cleared} ${cleared === 1 ? 'site' : 'sites'} in this browser. Next: open the recovery steps, from another device if this one may be compromised.`;
  } catch (error) {
    button.dataset.state = '';
    button.disabled = false;
    button.textContent = 'Clear this browser now';
    result.textContent = `Could not clear this browser: ${error instanceof Error ? error.message : String(error)}. Try again from the toolbar popup.`;
  } finally {
    clearInterval(progressPoll);
  }
  await load();
});

byId('emergency-recovery').addEventListener('click', () => {
  window.open(chrome.runtime.getURL('src/ui/recovery.html'), '_blank');
});

load();
