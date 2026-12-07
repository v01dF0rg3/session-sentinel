/** Presentation only. These views never authorize cleanup or infer a login from cookies. */
export function accountGroups(sites = [], relevance = {}) {
  const confirmed = new Set(relevance?.confirmed ?? []);
  const candidates = new Set(relevance?.questions ?? []);
  const groups = { confirmed: [], candidates: [], other: [] };
  for (const site of sites) {
    if (confirmed.has(site.domain)) groups.confirmed.push(site);
    else if (site.mode !== 'ignored' && (candidates.has(site.domain) || site.needsConfirmation)) groups.candidates.push(site);
    else groups.other.push(site);
  }
  return groups;
}

/**
 * A real count from the engine's run journal, written after every site — never an estimate.
 * Null when the run is not in progress or has nothing to count.
 * @param {any} report
 * @returns {{ done: number, total: number } | null}
 */
export function runProgress(report) {
  if (report?.status !== 'running') return null;
  const done = report.sites?.length ?? 0;
  const total = done + (report.pending?.length ?? 0);
  return total ? { done, total } : null;
}

/**
 * @param {{ done: number, total: number }} progress
 * @param {'popup' | 'page'} [surface] Where the person is reading it.
 */
export function progressDetail(progress, surface = 'popup') {
  // Clearing a whole browser can take a minute, and a static "working" reads as a hang.
  // Saying it may close matters as much as the count: the work is in the background worker,
  // and closing the popup or the setup page does not stop it.
  return `${progress.done} of ${progress.total} sites done. You can close this ${surface}; cleanup continues.`;
}

export function compactResult(report, running = false) {
  if (running) {
    const progress = runProgress(report);
    return {
      title: 'Cleanup in progress',
      detail: progress ? progressDetail(progress) : 'Waiting for the browser. You can review Activity.',
      tone: 'busy'
    };
  }
  if (!report) return { title: 'No activity yet', detail: 'Your next cleanup will appear here.', tone: 'neutral' };
  if (report.status === 'running' || report.pending?.length) return { title: 'Cleanup was interrupted', detail: 'Some work is unfinished. Review Activity.', tone: 'red' };
  const sites = report.sites ?? [];
  const failed = sites.filter((site) => site.outcome === 'failed' || site.localCleanup?.status === 'incomplete').length;
  if (failed) return { title: `${failed} site${failed === 1 ? ' needs' : 's need'} attention`, detail: 'Some cleanup could not be completed or verified.', tone: 'red' };
  if (!sites.length) return { title: 'No sites processed', detail: 'Review Activity for the scope and any skipped sites.', tone: 'neutral' };
  const attempted = sites.some((site) => ['logoutAttempted', 'loggedOut', 'revoked'].includes(site.outcome) || site.serverAction === 'attempted');
  if (!attempted && sites.some((site) => site.outcome !== 'cleared')) return { title: 'Review the cleanup result', detail: 'This result could not be fully interpreted. Open Activity.', tone: 'amber' };
  // The compromise path is two steps, and finishing the first is exactly when people stop.
  // So the result names the second instead of repeating a general caveat.
  if (report.trigger === 'emergency') {
    return {
      title: `Cleared ${sites.length} site${sites.length === 1 ? '' : 's'} in this browser`,
      detail: 'Next: open Recovery help to secure your accounts, from another device if this one may be compromised.',
      tone: 'amber'
    };
  }
  return {
    title: attempted ? 'Sign-out attempted' : 'Local cleanup finished',
    detail: 'Other sessions or stolen tokens may still work.',
    tone: 'amber'
  };
}

export function automationState(settings = {}) {
  if (!settings.onboarded) return { label: 'Set up automation', state: 'setup', hint: 'Automatic cleanup is off until setup is complete.' };
  if (!settings.enabled) return { label: 'Cleanup paused', state: 'paused', hint: 'Resume manual and automatic cleanup.' };
  const configured = ['onIdle', 'onLock', 'onBrowserClose'].some((key) => settings[key]?.enabled);
  return configured
    ? { label: 'Automation on', state: 'on', hint: 'Pause cleanup, including manual actions. This indicator is not a guarantee of account security.' }
    : { label: 'Automation off', state: 'off', hint: 'Open Settings to choose an automatic cleanup trigger.' };
}

/** Native buttons, roving tab focus, and separate scroll positions for each panel. */
export function createPopupTabs(root) {
  const tabs = [...root.querySelectorAll('[role="tab"]')];
  const panels = tabs.map((tab) => root.querySelector(`#${tab.getAttribute('aria-controls')}`));
  const scroll = new Map();
  let index = 0;
  function select(name, focusTab = false) {
    const next = tabs.findIndex((tab) => tab.dataset.view === name);
    if (next < 0) return;
    scroll.set(index, panels[index].scrollTop);
    index = next;
    tabs.forEach((tab, i) => {
      tab.setAttribute('aria-selected', String(i === index));
      tab.tabIndex = i === index ? 0 : -1;
      panels[i].hidden = i !== index;
    });
    panels[index].scrollTop = scroll.get(index) ?? 0;
    root.dataset.view = name;
    if (focusTab) tabs[index].focus({ preventScroll: true });
  }
  tabs.forEach((tab, i) => {
    tab.addEventListener('click', () => select(tab.dataset.view));
    tab.addEventListener('keydown', (event) => {
      const next = event.key === 'ArrowRight' ? (i + 1) % tabs.length
        : event.key === 'ArrowLeft' ? (i + tabs.length - 1) % tabs.length
          : event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : -1;
      if (next < 0) return;
      event.preventDefault();
      select(tabs[next].dataset.view, true);
    });
  });
  select('home');
  return { select };
}

/**
 * What the buddy says when the popup opens. Friendly and short, and never more than the
 * evidence supports: it counts confirmed accounts only and never says anything was signed
 * out. The mood only picks a face; the words carry the meaning.
 * @param {{ error?: boolean, paused?: boolean, onboarded?: boolean, attention?: boolean, confirmed?: number, hour?: number }} state
 * @returns {{ hello: string, line: string, mood: 'cute' | 'happy' | 'sleepy' | 'worried' }}
 */
export function greetingCopy(state = {}) {
  const hour = Number.isInteger(state.hour) ? state.hour : 12;
  const hello = hour < 5 ? 'Up late?' : hour < 12 ? 'Good morning!' : hour < 18 ? 'Hi there!' : 'Good evening!';
  if (state.error) return { hello: 'Hmm…', line: 'I could not read your accounts just now. The menu has the details.', mood: 'worried' };
  if (state.paused) return { hello: 'Zzz…', line: 'I am paused, so I will not tidy anything up. You can wake me from the menu.', mood: 'sleepy' };
  if (state.attention) return { hello: 'Welcome back!', line: 'Something from last time needs a quick look. You will find it in the menu.', mood: 'worried' };
  if (!state.onboarded) return { hello: 'Hi, I’m Senti!', line: 'I help you sign out of websites and tidy up what they leave behind. Let’s take a look together.', mood: 'happy' };
  const n = Number.isInteger(state.confirmed) && state.confirmed > 0 ? state.confirmed : 0;
  if (n) return { hello, line: `I’ve seen you sign in to ${n} ${n === 1 ? 'account' : 'accounts'} here. I can help you sign out when you’re done.`, mood: 'cute' };
  return { hello, line: 'I’m keeping watch. Nothing needs tidying right now.', mood: 'cute' };
}

/**
 * What Senti's screen says about the site in the current tab. The tag is a short label for
 * the chip; the line is what Senti says when the chip is pointed at. Never more than the
 * evidence: "account seen" means the engine confirmed a sign-in here, not that the session
 * is still live, and nothing here claims a sign-out happened.
 * @param {{ domain?: string | null, sites?: any[], relevance?: any }} state
 * @returns {{ state: 'confirmed' | 'kept' | 'candidate' | 'quiet', tag: string, line: string } | null}
 */
export function petSiteCopy({ domain, sites = [], relevance = {} } = {}) {
  if (!domain) return null;
  const groups = accountGroups(sites, relevance);
  const site = sites.find((/** @type {any} */ s) => s.domain === domain);
  if (site?.mode === 'ignored') {
    return { state: 'kept', tag: 'kept', line: 'You asked me to leave this site alone, so I skip it when I tidy up.' };
  }
  if (groups.confirmed.some((/** @type {any} */ s) => s.domain === domain)) {
    return { state: 'confirmed', tag: 'account seen', line: 'I’ve seen you sign in here. Click to sign out of just this site, or to keep it.' };
  }
  if (groups.candidates.some((/** @type {any} */ s) => s.domain === domain)) {
    return { state: 'candidate', tag: 'maybe', line: 'You might be signed in here. I haven’t seen proof, so bulk sign-out skips it.' };
  }
  return { state: 'quiet', tag: '', line: 'I haven’t seen you sign in here, so there’s nothing for me to sign out of.' };
}
