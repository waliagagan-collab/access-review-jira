import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import api from '@forge/api';
import { installFakes, fakeSite, call, drain, refuse, ok } from './fakes.js';
import { handler as worker, SWEEP_STOP, sweepPays, startTally } from '../src/worker.js';
import { handler as resolver } from '../src/index.js';
import { getScanState, getReviewRows, getReviewMeta, saveReview, setDecisions } from '../src/lib/store.js';
import { checkAdmin, JIRA_BUSY_MESSAGE } from '../src/lib/admin.js';
import { walkProbes, probeCosts, widestFirstPays, PROBES } from '../src/lib/jira.js';
import { isStale, ALLOWED_DAYS } from '../src/lib/scan.js';
import { waitMessage, busyMessage, nextHour, hourOf, SHARES } from '../src/lib/hourly-limit.js';

/**
 * Jira's hourly limit in this app: a snapshot that meets the limit or uses
 * its share waits and carries on; the administrator check answered 429 is
 * "busy"; a passed check is remembered for reading only; the first pass
 * stops when it no longer pays; the probes may go widest first; reading a
 * review again keeps the names. The clock is moved with `ahead`.
 */

const { data, pushed, hooks } = installFakes();
const realAsUser = api.asUser;
const realNow = Date.now;
let ahead = 0;
Date.now = () => realNow() + ahead;

const person = (accountId) => ({ accountId });
const recently = new Date(realNow() - 3 * 24 * 60 * 60 * 1000).toISOString();
const QUOTA = { 'RateLimit-Reason': 'jira-quota-global-based', 'Retry-After': '1800' };

/** The worker test's site: someone seen by the sweep, a commenter, an admin, a dormant person, a Confluence user, an empty group. */
const SITE = {
  roles: [{ key: 'jira-software', name: 'Jira Software', userCount: 4, groupDetails: [{ groupId: 'g-jsw', name: 'jira-software-users' }] }],
  groups: [
    { groupId: 'g-jsw', name: 'jira-software-users', members: ['admin-1', 'swept', 'commenter', 'dormant'] },
    { groupId: 'g-adm', name: 'JiraAdmins', members: ['admin-1'] },
    { groupId: 'g-conf', name: 'confluence-users', members: ['wiki-only'] },
    { groupId: 'g-empty', name: 'old-contractors', members: [] },
  ],
  swept: [{ fields: { created: recently, creator: person('swept'), reporter: person('swept') } }],
  active: (id, jql) => id === 'admin-1' || (id === 'commenter' && Number(/issue in updatedBy\("commenter", "-(\d+)d"\)/.exec(jql)?.[1]) >= 90),
};

const reset = (site = SITE) => {
  data.clear();
  pushed.length = 0;
  Object.assign(hooks, { beforeGet: null, beforeSet: null, failStorage: 0, failPush: null, admin: true });
  for (const list of [hooks.calls, hooks.writes, hooks.queued]) list.length = 0;
  hooks.jira = typeof site === 'function' ? site : fakeSite(site);
  api.asUser = realAsUser;
  ahead = 0;
};

const start = async (accountId = 'admin-1') => {
  const res = await call(resolver, 'startReview', { days: 90 }, { accountId });
  assert.equal(res.ok, true, res.error);
  return res.state.run;
};
const deliver = () => worker({ body: pushed.shift() });
const reads = (part) => hooks.calls.filter((p) => p.includes(part)).length;
const jqlOf = (path) => new URLSearchParams(path.slice(path.indexOf('?') + 1)).get('jql') ?? '';
const personSearches = (prefix = '') => hooks.calls.filter((p) => p.startsWith('/rest/api/3/search/jql') && jqlOf(p).includes(`CHANGED BY "${prefix}`)).length;
const spent = () => data.get('hourly-limit:spent') ?? {};

/** A whole snapshot of `site` with no limit in the way: its rows, for comparing. */
async function referenceRows(site = SITE) {
  reset(site);
  const run = await start();
  await drain(worker, pushed, { max: 500 });
  assert.equal((await getScanState()).status, 'complete');
  return { rows: await getReviewRows(run), meta: await getReviewMeta(run), points: spent().scan, searches: personSearches() };
}

// --- (a) the hourly limit in the middle of a snapshot -----------------------------------

test('a quota 429 mid-snapshot: the run saves its place and waits, a wake-up before the time reads nothing, then it carries on and reads nothing twice', async () => {
  const reference = await referenceRows();
  reset();
  const run = await start();
  await deliver(); // roles
  await deliver(); // groups
  const site = hooks.jira;
  let refusedOnce = false;
  hooks.jira = async (path) => {
    if (path.includes('groupId=g-adm') && !refusedOnce) {
      refusedOnce = true;
      return refuse(429, {}, QUOTA);
    }
    return site(path);
  };
  hooks.queued.length = 0;
  const res = await deliver(); // members: the first group, then the refusal
  assert.equal(res, undefined, 'no platform retry: the run waits by itself');

  const waiting = await getScanState();
  assert.equal(waiting.status, 'running');
  assert.equal(waiting.phase, 'members');
  assert.equal(waiting.memberCursor.index, 1, 'the group read before the refusal is saved');
  assert.equal(waiting.wait.why, 'quota');
  assert.ok(Math.abs(waiting.wait.until - (Date.now() + 1_800_000)) < 5_000, 'until the time Jira gave');
  assert.equal(hooks.queued.length, 1);
  assert.deepEqual(hooks.queued[0], { body: { run, seq: waiting.seq }, delayInSeconds: 900 }, 'the wait is sent in steps of 15 minutes at most');

  // The page says it waits; it is not stuck and offers no restart.
  const status = await call(resolver, 'getStatus');
  assert.equal(status.stale, false);
  assert.equal(status.waiting, waitMessage('Jira', waiting.wait, Date.now(), 'The snapshot'));
  assert.equal(status.waiting, "Jira's hourly limit for this app is used up. The snapshot carries on by itself in about 30 minutes; nothing is lost and you can leave this page.");
  assert.equal((await call(resolver, 'startReview', { days: 90 })).error, 'A review snapshot is already being built.', 'a waiting snapshot is not restarted');

  // 15 minutes on, before the time: nothing is read and the next look is queued.
  ahead = 15 * 60_000;
  const before = hooks.calls.length;
  hooks.queued.length = 0;
  await deliver();
  assert.equal(hooks.calls.length, before, 'no Jira call before the time');
  assert.equal((await getScanState()).wait.until, waiting.wait.until);
  assert.equal(hooks.queued.length, 1);
  assert.ok(hooks.queued[0].delayInSeconds >= 30 && hooks.queued[0].delayInSeconds <= 900);

  // After the time it carries on from its place.
  ahead = 31 * 60_000;
  await drain(worker, pushed, { max: 100 });
  const done = await getScanState();
  assert.equal(done.status, 'complete');
  assert.equal(done.wait, null);
  assert.equal(reads('groupId=g-jsw'), 1, 'the first group is not read again');
  assert.equal(reads('groupId=g-adm'), 2, 'the refused read, then the read');
  assert.equal(reads('groupId=g-conf'), 1);
  assert.equal(reads('/rest/api/3/applicationrole'), 1);
  assert.equal(reads('/rest/api/3/group/bulk'), 1);
  assert.deepEqual(await getReviewRows(run), reference.rows, 'the same review as without the limit');
});

test('a chained wait of 50 minutes takes four events and never asks Jira before its time', async () => {
  reset();
  await start();
  const site = hooks.jira;
  hooks.jira = async (path) => (path.startsWith('/rest/api/3/applicationrole') && !ahead ? refuse(429, {}, { ...QUOTA, 'Retry-After': '3000' }) : site(path));
  await deliver(); // roles: refused, nothing of its own to save
  const { wait } = await getScanState();
  assert.equal(wait.why, 'quota');
  let events = 0;
  const t0 = realNow();
  while ((await getScanState()).wait) {
    const delay = hooks.queued.at(-1).delayInSeconds;
    events += 1;
    ahead = Math.max(ahead, 1) + delay * 1000;
    const before = hooks.calls.length;
    await deliver();
    if ((await getScanState()).wait) assert.equal(hooks.calls.length, before);
    assert.ok(events < 10);
  }
  assert.equal(events, 4, '900 + 900 + 900 + about 305 seconds');
  assert.ok(realNow() + ahead >= wait.until && realNow() - t0 < 60_000);
  await drain(worker, pushed, { max: 100 });
  assert.equal((await getScanState()).status, 'complete');
});

// --- (b) the site's share running out -----------------------------------------------------

test('the share running out mid-snapshot: the same wait until the next hour, then it carries on and reads nothing twice', async () => {
  const reference = await referenceRows();
  reset();
  const run = await start();
  await deliver(); // roles
  await deliver(); // groups
  // The site has 105 points of its scan share left this hour: room for one page of members (101 at most), not two.
  const t = Date.now();
  data.set('hourly-limit:spent', { hour: hourOf(t), scan: SHARES.scan - 105, background: 0, screen: 0 });
  await deliver();
  const waiting = await getScanState();
  assert.equal(waiting.wait.why, 'share');
  assert.equal(waiting.wait.until, nextHour(t));
  assert.equal(waiting.memberCursor.index, 1);
  assert.equal(reads('groupId=g-jsw'), 1);
  assert.equal(reads('groupId=g-adm'), 0, 'stopped before the read, not after');
  assert.equal(spent().scan, SHARES.scan - 105 + 9, 'the group of four cost 1 + 2 x 4 points, counted for the site');

  const status = await call(resolver, 'getStatus');
  assert.equal(status.stale, false);
  assert.match(status.waiting, /^The snapshot has read as much from Jira as this app may in one hour on one site\. It carries on by itself in about .+; nothing is lost and you can leave this page\.$/);

  // Before the hour turns: nothing is read.
  ahead = Math.floor((nextHour(t) - t) / 2);
  const before = hooks.calls.length;
  await deliver();
  assert.equal(hooks.calls.length, before);

  // The next hour: a new share, and the run carries on from its place.
  ahead = nextHour(t) - t + 1000;
  await drain(worker, pushed, { max: 100 });
  assert.equal((await getScanState()).status, 'complete');
  assert.equal(reads('groupId=g-jsw'), 1);
  assert.equal(reads('groupId=g-adm'), 1);
  assert.deepEqual(await getReviewRows(run), reference.rows);
  assert.equal(spent().hour, hourOf(Date.now()), 'the new hour has its own count');
});

test('in the per-user check the share stops before a person, never half way through one', async () => {
  const reference = await referenceRows();
  reset();
  const run = await start();
  while ((await getScanState()).phase !== 'verify') await deliver();
  // Room for one person's check (12 at most) and a little, not for two.
  const t = Date.now();
  data.set('hourly-limit:spent', { hour: hourOf(t), scan: SHARES.scan - 15, background: 0, screen: 0 });
  await deliver();
  const waiting = await getScanState();
  assert.equal(waiting.wait.why, 'share');
  assert.ok(waiting.verified >= 1);
  ahead = nextHour(t) - t + 1000;
  await drain(worker, pushed, { max: 100 });
  assert.equal((await getScanState()).status, 'complete');
  assert.equal(personSearches(), reference.searches, 'every search once: the same number as without the share');
  assert.deepEqual(await getReviewRows(run), reference.rows);
});

// --- (c) the administrator check -----------------------------------------------------------

const answer = (res) => {
  let asked = 0;
  api.asUser = () => ({
    requestJira: async () => {
      asked += 1;
      return typeof res === 'function' ? res() : res;
    },
  });
  return () => asked;
};

test('the administrator check answered 429 is "busy" with the wait, never "not an administrator"', async () => {
  reset();
  answer(refuse(429, {}, { 'RateLimit-Reason': 'jira-quota-global-based', 'Retry-After': '1200' }));
  const gate = await checkAdmin({ context: { accountId: 'admin-1' } });
  assert.equal(gate.allowed, false);
  assert.equal(gate.reason, 'busy');
  assert.equal(gate.quota, true);
  assert.ok(Math.abs(gate.waitMs - 1_200_000) < 5_000);

  for (const key of ['getStatus', 'getReview', 'startReview', 'setDecision', 'cancelScan']) {
    const res = await call(resolver, key, { reviewId: 'x', accountId: 'u1', decision: 'keep' });
    assert.equal(res.forbidden, undefined, `${key} is not a lock-out`);
    assert.equal(res.limited, true, key);
    assert.equal(res.error, "Jira's hourly limit for this app is used up. Try again in about 20 minutes.", key);
  }
  assert.equal(await getScanState(), undefined, 'nothing was started');

  // A short "slow down": the app's own words, still not a lock-out.
  answer(refuse(429, {}, { 'Retry-After': '5' }));
  const short = await call(resolver, 'getStatus');
  assert.deepEqual(short, { ok: false, limited: true, error: JIRA_BUSY_MESSAGE });
  const slow = await checkAdmin({ context: { accountId: 'admin-1' } });
  assert.deepEqual({ reason: slow.reason, quota: slow.quota, waitMs: slow.waitMs }, { reason: 'busy', quota: false, waitMs: 5000 });

  assert.deepEqual([...data.keys()].filter((k) => k.startsWith('hourly-limit:admin:')), [], 'a check that did not pass is not remembered');
  assert.ok(spent().screen >= 1, 'each check is counted for the site');
});

test('a passed check is remembered two minutes for reading only; every change asks Jira again', async () => {
  reset();
  await saveReview({ id: '1000', status: 'open', startedBy: 'admin-1', generatedAt: '2026-11-01T02:40:00.000Z', days: 90, counts: { users: 2 } }, [{ accountId: 'u1', products: [], groups: [], admin: false, active: true }, { accountId: 'u2', products: [], groups: [], admin: false, active: true }], []);
  const asked = answer(() => ok({ permissions: { ADMINISTER: { havePermission: hooks.admin !== false } } }));

  assert.equal((await call(resolver, 'getStatus')).ok, true);
  assert.equal(asked(), 1);
  for (const key of ['getStatus', 'getSettings', 'getReview']) {
    assert.equal((await call(resolver, key, { reviewId: '1000' })).ok, true, key);
  }
  assert.equal(asked(), 1, 'the status poll, the settings and opening a review use the remembered check');

  const changes = [
    ['setDecision', { reviewId: '1000', accountId: 'u1', decision: 'keep' }],
    ['setDecisionsBulk', { reviewId: '1000', decision: 'keep' }],
    ['completeReview', { reviewId: '1000' }],
    ['reopenReview', { reviewId: '1000' }],
    ['hideReviewPrompt', {}],
    ['startReview', { days: 90 }],
    ['cancelScan', {}],
    ['deleteReview', { reviewId: '1000' }],
  ];
  for (const [key, payload] of changes) {
    const was = asked();
    await call(resolver, key, payload);
    assert.equal(asked(), was + 1, `${key} asks Jira`);
  }

  // Another person is not let in by the first one's check.
  const was = asked();
  await call(resolver, 'getStatus', {}, { accountId: 'admin-2' });
  assert.equal(asked(), was + 1);

  // Two minutes on, a read asks again.
  ahead = 121_000;
  await call(resolver, 'getStatus');
  assert.equal(asked(), was + 2);

  // Someone who stopped being an administrator: a change is refused at once.
  hooks.admin = false;
  assert.equal((await call(resolver, 'startReview', { days: 90 })).forbidden, true);
  assert.equal((await call(resolver, 'getStatus', {}, { accountId: 'admin-3' })).forbidden, true, 'never remembered as an administrator');

  // The record is a hash and a time: no account ID.
  const stored = [...data.entries()].filter(([k]) => k.startsWith('hourly-limit:admin:'));
  assert.ok(stored.length >= 2);
  assert.ok(!JSON.stringify(stored).includes('admin-1') && !JSON.stringify(stored).includes('admin-2'));
  for (const [, v] of stored) assert.deepEqual(Object.keys(v), ['until']);
});

// --- (d) the words on the screen -----------------------------------------------------------

test('a waiting snapshot is never stale while it waits; the 20 minutes count from the end of the wait', () => {
  const t = Date.parse('2026-12-01T10:00:00.000Z');
  const ago = (min) => new Date(t - min * 60_000).toISOString();
  const running = { status: 'running', updatedAt: ago(120) };
  assert.equal(isStale(running, t), true, 'not moved for two hours, no wait: stuck');
  assert.equal(isStale({ ...running, wait: { until: t + 10 * 60_000, why: 'quota' } }, t), false, 'waiting');
  assert.equal(isStale({ ...running, wait: { until: t - 5 * 60_000, why: 'share' } }, t), false, 'the wait ended five minutes ago');
  assert.equal(isStale({ ...running, wait: { until: t - 21 * 60_000, why: 'share' } }, t), true, 'nothing for 21 minutes after the wait');
  assert.equal(isStale({ status: 'running', updatedAt: ago(5), wait: null }, t), false);
});

test('the words: the wait, the hourly limit on a screen action, and nothing about "stuck" or "Access denied" for it', async () => {
  const t = Date.parse('2026-12-01T10:20:00.000Z');
  assert.equal(
    waitMessage('Jira', { until: t + 40 * 60_000, why: 'quota' }, t, 'The snapshot'),
    "Jira's hourly limit for this app is used up. The snapshot carries on by itself in about 40 minutes; nothing is lost and you can leave this page."
  );
  assert.equal(
    waitMessage('Jira', { until: t + 40 * 60_000, why: 'share' }, t, 'The snapshot'),
    'The snapshot has read as much from Jira as this app may in one hour on one site. It carries on by itself in about 40 minutes; nothing is lost and you can leave this page.'
  );
  assert.equal(busyMessage('Jira', 12 * 60_000), "Jira's hourly limit for this app is used up. Try again in about 12 minutes.");

  // Opening a review while the limit is used up says so, not "Could not load the review".
  reset();
  await saveReview({ id: '1000', status: 'open', startedBy: 'admin-1', generatedAt: '2026-11-01T02:40:00.000Z', days: 90 }, [{ accountId: 'u1', products: [], groups: [], admin: false, active: true }], []);
  hooks.jira = async (path) => (path.startsWith('/rest/api/3/user/bulk') ? refuse(429, {}, { ...QUOTA, 'Retry-After': '600' }) : refuse(404));
  const read = await call(resolver, 'getReview', { reviewId: '1000' });
  assert.equal(read.ok, false);
  assert.equal(read.limited, true);
  assert.equal(read.forbidden, undefined);
  assert.equal(read.error, "Jira's hourly limit for this app is used up. Try again in about 10 minutes.");

  // The page and the evidence frame show those words as they are.
  const ui = readFileSync(new URL('../src/frontend/index.jsx', import.meta.url), 'utf8');
  const frame = readFileSync(new URL('../src/frame/index.js', import.meta.url), 'utf8');
  assert.match(ui, /const POLL_MS = 15_000;/);
  assert.ok(ui.includes('setInterval(refresh, POLL_MS)') && !/setInterval\(refresh, \d/.test(ui), 'the status is polled every 15 seconds');
  assert.ok(ui.includes('status?.waiting'), 'a waiting snapshot shows the wait');
  assert.ok(ui.includes('if (res?.limited) {') && ui.includes('setStatusNote(res.error)'), 'a busy check keeps the page as it is');
  assert.ok(/\{status\?\.forbidden && \(|if \(status\?\.forbidden\) \{/.test(ui), '"Access denied" only for someone who is not an administrator');
  assert.ok(ui.includes("failText('Could not load the review', err)") && ui.includes('err?.limited ? err.message'));
  assert.ok(frame.includes('err?.limited ? err.message') && frame.includes("failText('Could not build the file', err)"));
});

// --- B. the first pass stops when it no longer pays -----------------------------------------

const ids = (from, to) => Array.from({ length: to - from }, (_, i) => `u${String(from + i).padStart(3, '0')}`);
// 100 people: u000-u059 active in the window, u060-u069 last active 120 days ago, u070-u079 300 days ago, u080-u099 never.
const lastActive = (id) => {
  const n = Number(id.slice(1));
  return n < 60 ? 3 : n < 70 ? 120 : n < 80 ? 300 : Infinity;
};
// What each page of the first pass shows for the first time: 40, 12, 4, 2, 1, 1, then nobody new.
const FIRST_SEEN = [ids(0, 40), ids(40, 52), ids(52, 56), ids(56, 58), ids(58, 59), ids(59, 60)];
const SWEEP_PAGES = 20;
const pageIssues = (p) => {
  const fresh = FIRST_SEEN[p] ?? [];
  return Array.from({ length: 50 }, (_, i) => ({ fields: { created: recently, creator: person(fresh[i] ?? (i % 2 ? 'u000' : 'outsider')) } }));
};

function busySite() {
  const base = fakeSite({ groups: [{ groupId: 'g-all', name: 'jira-users', members: ids(0, 100) }] });
  return (path) => {
    if (!path.startsWith('/rest/api/3/search/jql')) return base(path);
    const jql = jqlOf(path);
    if (jql.startsWith('updated >=')) {
      const p = Number(new URLSearchParams(path.slice(path.indexOf('?') + 1)).get('nextPageToken') ?? 0);
      const last = p >= SWEEP_PAGES - 1;
      return ok({ issues: pageIssues(p), ...(last ? { isLast: true } : { nextPageToken: String(p + 1) }) });
    }
    // Every clause of the per-user query widens with the window, as in Jira.
    const id = /CHANGED BY "([^"]+)"/.exec(jql)?.[1] ?? '';
    const days = Number(/updatedBy\("[^"]+", "-(\d+)d"\)/.exec(jql)?.[1]);
    return ok({ issues: /^u\d{3}$/.test(id) && lastActive(id) <= days ? [{ id: '1' }] : [] });
  };
}

test('the first pass stops once its pages stop paying, and the review is the same: who is active, every band, every count', async () => {
  const sweepCalls = () => hooks.calls.filter((p) => p.startsWith('/rest/api/3/search/jql') && jqlOf(p).startsWith('updated >=')).length;

  // With the stop: three pages (40 + 12 + 4 = 56 new people, 112 points saved, 153 spent).
  const stopped = await referenceRows(busySite());
  assert.equal(sweepCalls(), 3);
  assert.equal(stopped.meta.sweepStopped, true);
  assert.equal(stopped.meta.sweepTruncated, false);

  // Without it: all twenty pages.
  const lookback = SWEEP_STOP.lookbackPages;
  SWEEP_STOP.lookbackPages = Infinity;
  let whole;
  try {
    whole = await referenceRows(busySite());
  } finally {
    SWEEP_STOP.lookbackPages = lookback;
  }
  assert.equal(sweepCalls(), SWEEP_PAGES);
  assert.equal(whole.meta.sweepStopped, false);

  // The same review, but for the "last seen" date of the four people only the later pages showed.
  const later = new Set(ids(56, 60));
  const withoutDate = (rows) => rows.map((r) => (later.has(r.accountId) ? (({ lastActivityAt, ...rest }) => rest)(r) : r));
  assert.deepEqual(withoutDate(stopped.rows), withoutDate(whole.rows));
  for (const r of stopped.rows) if (later.has(r.accountId)) assert.equal(r.lastActivityAt, undefined);
  for (const r of whole.rows) if (later.has(r.accountId)) assert.equal(r.lastActivityAt, recently);
  assert.deepEqual(stopped.meta.counts, whole.meta.counts);
  assert.deepEqual(stopped.meta.counts, { users: 100, admins: 0, inactive: 40, unchecked: 0, noAccess: 100 });
  assert.deepEqual(stopped.meta.warnings, whole.meta.warnings);
  const band = (rows) => Object.fromEntries(rows.map((r) => [r.accountId, r.active ? 'active' : r.bucket]));
  assert.equal(band(stopped.rows).u065, '90-180');
  assert.equal(band(stopped.rows).u075, '180-365');
  assert.equal(band(stopped.rows).u090, 'over-365');
  assert.ok(stopped.points < whole.points, `${stopped.points} < ${whole.points} points`);
});

test('sweepPays: the last three pages must find at least 77 new people (3 x 51 points / 2 a check)', () => {
  assert.equal(sweepPays([]), true);
  assert.equal(sweepPays([0, 0]), true, 'fewer than three pages: read on');
  assert.equal(sweepPays([40, 30, 7]), true, '77 people save 154 points, more than the 153 the pages cost');
  assert.equal(sweepPays([40, 30, 6]), false, '76 save 152');
  assert.equal(sweepPays([100, 0, 0, 0]), false, 'only the last three count');
  assert.equal(SWEEP_STOP.pagePoints, 51);
  assert.equal(SWEEP_STOP.checkPoints, 2);
});

test('after a first pass that read everything, a person with nothing in a year costs one search, and the bands are the same', async () => {
  const lookback = SWEEP_STOP.lookbackPages;
  SWEEP_STOP.lookbackPages = Infinity;
  try {
    const run = await referenceRows(busySite());
    // 40 people the first pass did not see: 10 at 90-180, 10 at 180-365, 20 never. Narrow first would ask
    // 2, 3 and 3 times: 110 searches. Widest first asks the 20 who never did anything once each.
    const searches = personSearches('u');
    assert.ok(searches < 110, `${searches} searches`);
    const byId = Object.fromEntries(run.rows.map((r) => [r.accountId, r]));
    for (const id of ids(60, 70)) assert.equal(byId[id].bucket, '90-180');
    for (const id of ids(70, 80)) assert.equal(byId[id].bucket, '180-365');
    for (const id of ids(80, 100)) assert.equal(byId[id].label, 'Over a year, or never');
    const never = hooks.calls.filter((p) => jqlOf(p).includes('CHANGED BY "u099"'));
    assert.ok(never.length <= 3);
  } finally {
    SWEEP_STOP.lookbackPages = lookback;
  }
});

test('both orders of the probes give the same answer for every person and window; widest first costs 1 for nothing in a year', async () => {
  for (const days of ALLOWED_DAYS) {
    const windows = [days, ...PROBES.filter((p) => p > days)];
    for (let level = 0; level <= windows.length; level++) {
      // Someone first found at `level`: every wider window finds them too, as in Jira.
      const asked = { narrow: [], widest: [] };
      const ask = (order) => async (p) => {
        asked[order].push(p);
        return level < windows.length && p >= windows[level];
      };
      const narrow = await walkProbes(days, false, ask('narrow'));
      const widest = await walkProbes(days, true, ask('widest'));
      assert.deepEqual(widest, narrow, `days ${days}, level ${level}`);
    }
  }
  assert.deepEqual(await probeCosts(90, false), [2, 3, 4, 3]);
  assert.deepEqual(await probeCosts(90, true), [4, 5, 4, 1]);
  assert.deepEqual(await probeCosts(180, false), [2, 3, 2]);
  assert.deepEqual(await probeCosts(180, true), [4, 3, 1]);
  assert.deepEqual(await probeCosts(365, false), [2, 1]);
  assert.deepEqual(await probeCosts(365, true), [2, 1]);

  const narrow = await probeCosts(90, false);
  const widest = await probeCosts(90, true);
  assert.equal(widestFirstPays([0, 0, 0, 1], narrow, widest), true);
  assert.equal(widestFirstPays([1, 0, 0, 0], narrow, widest), false);
  assert.equal(widestFirstPays([3, 2, 1, 5], narrow, widest), false, 'a tie keeps the narrow order');
  assert.equal(widestFirstPays([3, 2, 1, 6], narrow, widest), true);
  assert.deepEqual(startTally({ days: 90 }), [0, 0, 0, 1], 'after a whole first pass: most likely long dormant');
  assert.deepEqual(startTally({ days: 90, sweepStopped: true }), [1, 0, 0, 0]);
  assert.deepEqual(startTally({ days: 365, sweepTruncated: true }), [1, 0]);
});

// --- D. reading a review ----------------------------------------------------------------------

test('a review read again without names asks Jira only about the admins who acted; every read is counted as a screen read', async () => {
  reset();
  const rows = ['u1', 'u2', 'u3'].map((accountId) => ({ accountId, products: [], groups: [], admin: false, active: true }));
  await saveReview({ id: '1000', status: 'open', startedBy: 'admin-1', generatedAt: '2026-11-01T02:40:00.000Z', days: 90, changes: { counts: { removed: 1 }, removed: ['gone-1'] } }, rows, []);
  await setDecisions(await getReviewMeta('1000'), [{ accountId: 'u1', decision: 'keep', note: '', by: 'admin-2', at: '2026-11-02T00:00:00.000Z' }]);
  const looked = () => hooks.calls.filter((p) => p.startsWith('/rest/api/3/user/bulk')).flatMap((p) => new URLSearchParams(p.slice(p.indexOf('?') + 1)).getAll('accountId'));

  const full = await call(resolver, 'getReview', { reviewId: '1000' });
  assert.deepEqual(full.rows.map((r) => r.displayName), ['Name of u1', 'Name of u2', 'Name of u3']);
  assert.deepEqual(new Set(looked()), new Set(['u1', 'u2', 'u3', 'admin-1', 'admin-2', 'gone-1']));
  const screen = spent().screen;
  assert.ok(screen >= 1 + 2 * 3 + 1 + 2 * 3, 'names cost 2 points a person, counted as screen reads');

  hooks.calls.length = 0;
  const light = await call(resolver, 'getReview', { reviewId: '1000', names: false });
  assert.equal(light.ok, true);
  assert.deepEqual(new Set(looked()), new Set(['admin-1', 'admin-2']), 'no person of the review is looked up');
  assert.deepEqual(light.rows.map((r) => r.displayName), [null, null, null]);
  assert.equal(light.rows[0].decision, 'keep');
  assert.equal(light.rows[0].decidedByName, 'Name of admin-2');
  assert.equal(light.review.startedByName, 'Name of admin-1');
  assert.equal(light.review.gone, null);
  assert.ok(spent().screen > screen);

  // The page uses it after a bulk decision, a sign-off and a reopen, and keeps its names.
  const ui = readFileSync(new URL('../src/frontend/index.jsx', import.meta.url), 'utf8');
  assert.equal(ui.match(/await reload\(\{ keepNames: true \}\);/g)?.length, 4, 'bulk keep, sign-off (twice) and reopen');
  assert.ok(ui.includes('...(known ? { names: false } : {})'));
  assert.ok(ui.includes('await load(null);'), 'a row it has no name for means a full read');
});
