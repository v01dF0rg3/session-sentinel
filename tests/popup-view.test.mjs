import { test } from 'node:test';
import assert from 'node:assert/strict';
import { accountGroups, automationState, compactResult, greetingCopy, petSiteCopy, progressDetail, runProgress } from '../src/ui/popup-view.js';

test('missing account evidence never promotes cookie sites to Confirmed', () => {
  const sites = [{ domain: 'visitor.example' }];
  assert.deepEqual(accountGroups(sites).confirmed, []);
  assert.deepEqual(accountGroups(sites, null).other, sites);
  assert.deepEqual(accountGroups(sites, { used: ['visitor.example'] }).confirmed, []);
});

test('account categories are disjoint, retain kept sites, and require explicit evidence', () => {
  const sites = [
    { domain: 'confirmed.example' },
    { domain: 'kept-confirmed.example', mode: 'ignored' },
    { domain: 'candidate.example', needsConfirmation: true },
    { domain: 'question.example' },
    { domain: 'kept-visitor.example', mode: 'ignored', needsConfirmation: true },
    { domain: 'visitor.example' }
  ];
  const groups = accountGroups(sites, { confirmed: ['confirmed.example', 'kept-confirmed.example'], questions: ['question.example'] });
  assert.deepEqual(groups.confirmed.map((s) => s.domain), ['confirmed.example', 'kept-confirmed.example']);
  assert.deepEqual(groups.candidates.map((s) => s.domain), ['candidate.example', 'question.example']);
  assert.deepEqual(groups.other.map((s) => s.domain), ['kept-visitor.example', 'visitor.example']);
  assert.equal(new Set(Object.values(groups).flat()).size, sites.length);
});

test('explicit confirmation wins over a stale candidate marker', () => {
  const site = { domain: 'confirmed.example', needsConfirmation: true };
  assert.deepEqual(accountGroups([site], { confirmed: [site.domain], questions: [site.domain] }), { confirmed: [site], candidates: [], other: [] });
});

test('an active run has indeterminate copy, not invented progress or completion', () => {
  const result = compactResult({ status: 'running', sites: [] }, true);
  assert.equal(result.tone, 'busy');
  assert.match(result.title, /in progress/);
  assert.doesNotMatch(JSON.stringify(result), /%|signed out|safe|complete/i);
});

test('unfinished work remains attention-worthy even if completed sites look successful', () => {
  for (const report of [
    { status: 'running', sites: [{ outcome: 'cleared' }] },
    { status: 'complete', pending: ['unfinished.example'], sites: [{ outcome: 'cleared' }] }
  ]) {
    assert.equal(compactResult(report).tone, 'red');
    assert.match(compactResult(report).detail, /unfinished/);
  }
});

test('local failures are not hidden by website sign-out attempts', () => {
  const result = compactResult({ sites: [{ outcome: 'logoutAttempted' }, { outcome: 'failed' }, { outcome: 'revoked', localCleanup: { status: 'incomplete' } }] });
  assert.equal(result.tone, 'red');
  assert.match(result.title, /2 sites need attention/);
});

for (const outcome of ['logoutAttempted', 'loggedOut', 'revoked', 'cleared']) {
  test(`${outcome} never becomes an all-safe animation or result`, () => {
    const result = compactResult({ sites: [{ outcome, verified: true }] });
    assert.equal(result.tone, 'amber');
    assert.match(result.detail, /stolen tokens may still work/);
    assert.doesNotMatch(result.title, /revoked|safe|protected|signed out/i);
  });
}

test('empty and unrecognised reports do not claim a cleanup succeeded', () => {
  assert.match(compactResult(null).title, /No activity/);
  assert.match(compactResult({ sites: [] }).title, /No sites processed/);
  assert.match(compactResult({ sites: [{ outcome: 'unrecognised' }] }).title, /Review/);
});

test('setup, pause, no configured triggers, and active automation have distinct labels', () => {
  assert.equal(automationState({ enabled: true }).state, 'setup');
  assert.equal(automationState({ onboarded: true, enabled: false }).state, 'paused');
  assert.equal(automationState({ onboarded: true, enabled: true }).state, 'off');
  for (const trigger of ['onIdle', 'onLock', 'onBrowserClose']) {
    assert.equal(automationState({ onboarded: true, enabled: true, [trigger]: { enabled: true } }).state, 'on');
  }
});

test('a finished emergency clear names the next step instead of a general caveat', () => {
  // Clearing this browser is step one of two, and finishing step one is when people stop.
  const result = compactResult({
    trigger: 'emergency',
    sites: [
      { domain: 'riotgames.com', outcome: 'cleared' },
      { domain: 'discord.com', outcome: 'cleared' }
    ]
  });
  assert.equal(result.title, 'Cleared 2 sites in this browser');
  assert.match(result.detail, /Recovery help/);
  assert.match(result.detail, /another device/);
  assert.doesNotMatch(`${result.title} ${result.detail}`, /signed out|revoked|safe/i, 'claims only local cleanup');
});

test('an emergency clear with a failure still reports the failure first', () => {
  const result = compactResult({
    trigger: 'emergency',
    sites: [{ domain: 'a.example', outcome: 'cleared' }, { domain: 'b.example', outcome: 'failed' }]
  });
  assert.equal(result.tone, 'red');
  assert.match(result.title, /needs attention/);
});

test('a long run shows a real count from the journal, not an estimate', () => {
  // Clearing a whole browser can take a minute; a message that never changes reads as a hang.
  const report = { status: 'running', sites: [{}, {}, {}], pending: ['a.example', 'b.example'] };
  assert.deepEqual(runProgress(report), { done: 3, total: 5 });

  const result = compactResult(report, true);
  assert.equal(result.detail, '3 of 5 sites done. You can close this popup; cleanup continues.');
  assert.doesNotMatch(JSON.stringify(result), /%|signed out|safe|complete/i, 'a count, never a percentage or a reassurance');
});

test('nothing to count means no count', () => {
  assert.equal(runProgress({ status: 'complete', sites: [{}], pending: [] }), null, 'a finished run is not progress');
  assert.equal(runProgress({ status: 'running', sites: [], pending: [] }), null, 'an empty run has nothing to show');
  assert.equal(runProgress(null), null);
  assert.match(compactResult({ status: 'running', sites: [] }, true).detail, /Waiting for the browser/);
});

test('the progress line names the surface the person is actually on', () => {
  // The setup page is a tab, not the popup; telling someone to close "this popup" there
  // describes a window they cannot see.
  assert.match(progressDetail({ done: 1, total: 2 }), /close this popup/);
  assert.match(progressDetail({ done: 1, total: 2 }, 'page'), /close this page/);
});

test('the greeting is friendly but claims no more than the evidence', () => {
  const ready = greetingCopy({ onboarded: true, confirmed: 3, hour: 9 });
  assert.equal(ready.hello, 'Good morning!');
  assert.match(ready.line, /3 accounts/);
  assert.equal(greetingCopy({ onboarded: true, confirmed: 1, hour: 20 }).hello, 'Good evening!');
  assert.match(greetingCopy({ onboarded: true, confirmed: 1 }).line, /1 account here/);
  assert.match(greetingCopy({ onboarded: true, confirmed: 0 }).line, /Nothing needs tidying/);
  assert.equal(greetingCopy({ onboarded: false, confirmed: 9 }).mood, 'happy');
  assert.equal(greetingCopy({ onboarded: true, paused: true, confirmed: 4 }).mood, 'sleepy');
  assert.equal(greetingCopy({ onboarded: true, attention: true, confirmed: 4 }).mood, 'worried');
  assert.equal(greetingCopy({ error: true, paused: true }).hello, 'Hmm…');
  // Bad input falls back safely rather than printing NaN or undefined.
  assert.match(greetingCopy({ onboarded: true, confirmed: Number.NaN, hour: Number.NaN }).line, /Nothing needs tidying/);
  for (const state of [{}, { onboarded: true, confirmed: 5 }, { attention: true }, { paused: true }, { error: true }]) {
    const { hello, line } = greetingCopy(state);
    assert.doesNotMatch(`${hello} ${line}`, /signed (you )?out|revoked|safe now|protected/i, 'the greeting never claims an outcome');
  }
});

test('the pet screen names the current site with no more than the evidence shows', () => {
  const sites = [{ domain: 'github.com' }, { domain: 'kept.example', mode: 'ignored' }, { domain: 'maybe.example', needsConfirmation: true }, { domain: 'news.example' }];
  const relevance = { confirmed: ['github.com', 'kept.example'] };
  assert.equal(petSiteCopy({ domain: null, sites, relevance }), null);
  assert.equal(petSiteCopy({ domain: 'github.com', sites, relevance })?.state, 'confirmed');
  assert.equal(petSiteCopy({ domain: 'kept.example', sites, relevance })?.state, 'kept');
  assert.equal(petSiteCopy({ domain: 'maybe.example', sites, relevance })?.state, 'candidate');
  assert.equal(petSiteCopy({ domain: 'news.example', sites, relevance })?.state, 'quiet');
  assert.equal(petSiteCopy({ domain: 'unseen.example', sites, relevance })?.state, 'quiet');
  for (const domain of ['github.com', 'kept.example', 'maybe.example', 'news.example']) {
    const copy = petSiteCopy({ domain, sites, relevance });
    assert.doesNotMatch(`${copy?.tag} ${copy?.line}`, /signed (you )?out|revoked|safe now|logged out/i);
  }
});
