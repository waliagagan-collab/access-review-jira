// Every retry request (InvocationError) carries retryData: Forge's runtime fails one without it (seen November 2026).
import { Queue, InvocationError, InvocationErrorCode } from '@forge/events';
import {
  fetchApplicationRoles,
  fetchGroupListPage,
  fetchGroupMemberPage,
  fetchActivityPage,
  verifyCandidate,
  wasActiveWithin,
  probeCosts,
  widestFirstPays,
  PROBE_MOST,
  PROBES,
} from './lib/jira.js';
import {
  SHARDS,
  GROUP_PAGE,
  chunk,
  getScanState,
  setScanState,
  upsertUsers,
  markActive,
  getShardUsers,
  getShardActive,
  getGroupPage,
  setGroupPage,
  setGrants,
  getGrants,
  clearRun,
  saveReview,
  listReviews,
  getReviewRows,
  limitStore,
} from './lib/store.js';
import { isAdminGroupName, buildRow, sortRows, groupSummary, diffReviews, flagChanges } from './lib/review.js';
import { openRun, mustWait, waitStep, isWaiting } from './lib/hourly-limit.js';

const queue = new Queue({ key: 'scan-queue' });

/**
 * A review snapshot is built by a state machine driven by the async event
 * queue:
 *
 *   roles -> groups -> members -> issues -> verify -> finalize
 *
 * Each invocation does a bounded slice, commits its cursor, and re-queues
 * itself. Work inside a slice is accumulated in memory and written to storage
 * at the end; the member and sweep steps also save part way through a slice
 * (without a new event). If a slice dies mid-way, the platform delivers the
 * event again and the slice resumes from the last committed cursor; every
 * write is idempotent, so replaying is safe.
 *
 * Forge allows a chain of at most 1,000 queue pushes from one start, so
 * slices are long (minutes, not seconds) to keep a large site well inside
 * that. If a push fails all the same, the run is marked paused with
 * everything kept, and the page's status call sends the next event.
 *
 * The scan record itself stays small: groups go to storage in pages of their
 * own, users and activity into shards, so a site with thousands of groups and
 * users never pushes one stored value past the size limit.
 *
 * Jira's hourly limit (lib/hourly-limit.js): every slice reads on a meter
 * opened for this site's share ('scan'). When the share or Jira's own
 * allowance for the app is used up, the slice saves its place, the record
 * says `wait: { until, why }`, and a delayed event (at most 15 minutes, then
 * another) looks again; an event that arrives before `until` reads nothing.
 * The snapshot carries on where it stopped. A short "slow down" 429 is still
 * retried by the platform after the pause Jira asks for.
 */
const SLICE = {
  groupPages: 120,
  memberPages: 200,
  issuePages: 75,
  verifyUsers: 250,
  // A slice saves its place every so many pages, so a retry after a Jira
  // error reads again only what came after.
  memberSaveEvery: 50,
  issueSaveEvery: 25,
  softBudgetMs: 240_000, // stop early; the manifest gives the function 300s
};
const ISSUE_PAGE = 50;
const MAX_ISSUE_PAGES = 400; // sweep ceiling; verify makes a partial sweep harmless
const MAX_TRANSIENT_RETRIES = 6;

/**
 * The first pass stops when it no longer pays for itself in Jira's points.
 * A page of 50 work items costs 1 + 50 = 51 points. Each person it finds for
 * the first time saves the one-by-one check that would otherwise prove them
 * active: one search that finds a work item, 2 points. So when the last 3
 * pages together found fewer than 3 x 51 / 2 = 76.5 new people (about 25 a
 * page), reading on costs more than checking the rest one by one, and the
 * pass stops. The per-user check covers everyone it did not find, so who is
 * active, and the band of everyone who is not, stay the same; only "last
 * seen" dates can be fewer or earlier.
 */
export const SWEEP_STOP = {
  pagePoints: 1 + ISSUE_PAGE, // 51
  checkPoints: PROBE_MOST, // 2
  lookbackPages: 3,
};
/** Pure: do the new people found on the last pages (`recent`, one count a page) still pay for the next page? */
export function sweepPays(recent) {
  const { pagePoints, checkPoints, lookbackPages } = SWEEP_STOP;
  const last = (recent ?? []).slice(-lookbackPages);
  return last.length < lookbackPages || last.reduce((a, b) => a + b, 0) * checkPoints >= lookbackPages * pagePoints;
}

/**
 * The most one person's check can cost: up to three searches (the window and
 * two wider probes) of 2 points each, all asked again without the work-log
 * clauses when Jira rejects them. A person is started only when that fits, so
 * the share never stops a check half way.
 */
const PERSON_MOST = 2 * (PROBES.length + 1) * PROBE_MOST;

/** Reasons a slice stops reading and saves its place: a short 429, or the hourly limit or the share. */
const stops = (err) => Boolean(err?.rateLimited) || mustWait(err);

const SWEEP_LIMIT = (MAX_ISSUE_PAGES * ISSUE_PAGE).toLocaleString('en-US');
// The per-user check uses updatedBy(), which covers comments, so a sweep that
// stopped early costs nobody their "active": only the "last seen" date.
export const SWEEP_TRUNCATED_WARNING =
  `This site had more than ${SWEEP_LIMIT} issues updated in the window, so the first pass read the ${SWEEP_LIMIT} most recently updated. Everyone it did not find there was then checked one by one against all issues the app can see, so nobody is shown as inactive because of this limit. People found only by that second check show as Active with no "last seen" date.`;
export const NO_ROLES_WARNING =
  'Application roles were not readable, so the review cannot say which Jira product each group grants. Group membership and activity are still complete.';
export const NO_WORKLOG_WARNING =
  'Jira would not search work logs on this site (time tracking may be off or hidden), so the per-user check ran without them. Every other kind of update was still checked.';
export const uncheckedWarning = (n) =>
  `Jira rejected the activity query for ${n} ${n === 1 ? 'user' : 'users'}. They are marked "Not checked": neither active nor inactive. Check them by hand.`;

const now = () => Date.now();
const overBudget = (t0) => now() - t0 > SLICE.softBudgetMs;
const START_CURSOR = { page: 0, index: 0, startAt: 0, count: 0 };

// @forge/events v2+ invokes a consumer function directly with an AsyncEvent;
// the pushed payload is on `event.body`. Resolvers are not used here.
export async function handler(event) {
  const body = event?.body ?? {};
  const state = await getScanState();
  if (!state || state.status !== 'running' || state.run !== body.run) {
    return; // superseded or cancelled: drop the event, do not re-queue
  }
  // Events are delivered at least once. Every commit bumps `seq` and sends it
  // with the next event, so a duplicate or late copy is dropped instead of
  // running the slice twice and forking the scan.
  if ((body.seq ?? 0) !== (state.seq ?? 0)) return;

  // Waiting for Jira's hourly limit or this site's share of it: nothing is
  // read before the time. The next look is queued, at most 15 minutes on.
  if (isWaiting(state.wait, now())) {
    await commit(state, { wait: state.wait }, { delay: waitStep(state.wait.until, now()) });
    return undefined;
  }

  const run = await openRun(limitStore, now, 'scan');
  try {
    switch (state.phase) {
      case 'roles':
        await doRoles(state, run);
        break;
      case 'groups':
        await doGroups(state, run);
        break;
      case 'members':
        await doMembers(state, run);
        break;
      case 'issues':
        await doIssues(state, run);
        break;
      case 'verify':
        await doVerify(state, run);
        break;
      case 'finalize':
        await doFinalize(state);
        break;
      default:
        return await fail(state, `Unknown scan phase "${state.phase}"`);
    }
    return undefined;
  } catch (err) {
    // A step with no place of its own to save (the roles, the first check of
    // the per-user query): the run waits where it is.
    if (mustWait(err)) {
      await waitFor(state, {}, err);
      return undefined;
    }
    if (err.rateLimited) {
      return new InvocationError({
        retryAfter: err.retryAfter,
        retryReason: InvocationErrorCode.FUNCTION_UPSTREAM_RATE_LIMITED,
        retryData: { retry: true },
      });
    }
    // A retry resumes from the last committed cursor: the start of the
    // slice, or where the member or sweep step last saved its place.
    // Bounded: a Jira outage should surface as a failed scan, not a scan that
    // spins for the whole retention window.
    const retries = event?.retryContext?.retryCount ?? 0;
    if (err.retryable && retries < MAX_TRANSIENT_RETRIES) {
      return new InvocationError({
        retryAfter: 15 * (retries + 1),
        retryReason: InvocationErrorCode.FUNCTION_RETRY_REQUEST,
        retryData: { retry: true },
      });
    }
    return fail(state, String(err?.message ?? err));
  } finally {
    // What this slice read is added to the site's count for the hour.
    await run.close();
  }
}

/**
 * Is this invocation still the one that owns the run? False once the run was
 * cancelled or restarted, and false when another copy of the same event has
 * already committed (the queue delivers at least once). A slice asks this
 * before it writes anything.
 */
async function owns(state) {
  const fresh = await getScanState();
  return Boolean(fresh && fresh.run === state.run && fresh.status === 'running' && (fresh.seq ?? 0) === (state.seq ?? 0));
}

/**
 * Commit a patch only if this run is still the live one. A cancel that lands
 * mid-slice must win; without this check the slice would overwrite it with
 * its stale `status: 'running'` snapshot and carry on. A superseded slice's
 * scratch writes belong to a run nobody will finish, so they are cleared.
 *
 * A slice whose sequence number is no longer the stored one lost to another
 * copy of the same event: it writes nothing and pushes nothing.
 *
 * `delay`: seconds before the next event arrives (a wait for the hourly
 * limit). A commit without `wait` in its patch ends any wait.
 */
async function commit(state, patch, { requeue = true, delay = 0 } = {}) {
  const fresh = await getScanState();
  if (!fresh || fresh.run !== state.run || fresh.status !== 'running') {
    await clearRun(state.run, Math.max(state.groupPages ?? 0, patch.groupPages ?? 0), Math.max(state.grantPages ?? 0, patch.grantPages ?? 0));
    return false;
  }
  if ((fresh.seq ?? 0) !== (state.seq ?? 0)) return false;
  // The seq only moves when a new event is sent; a pause (rate limit) keeps
  // it, so the platform's retry of the same event is still accepted.
  const seq = requeue ? (fresh.seq ?? 0) + 1 : (fresh.seq ?? 0);
  const next = { ...fresh, ...patch, seq, paused: false, pauseReason: null, wait: patch.wait ?? null };
  await setScanState(next);
  if (requeue) {
    try {
      await queue.push({ body: { run: state.run, seq }, ...(delay > 0 ? { delayInSeconds: delay } : {}) });
    } catch (err) {
      // The work is saved and nothing is deleted. The run waits, paused, for
      // the page's status call to send this event again as a new chain.
      await setScanState({ ...next, paused: true, pauseReason: String(err?.message ?? err) });
    }
  }
  return true;
}

/**
 * A rate limit mid-slice: save what the slice collected so far, commit the
 * cursor without re-queueing, then rethrow so the handler asks the platform
 * to retry after Retry-After. The retry resumes from the committed cursor.
 * The hourly limit, or this site's share of it, is a wait instead (waitFor).
 */
async function pause(state, patch, err) {
  if (mustWait(err)) return waitFor(state, patch, err);
  await commit(state, patch, { requeue: false });
  throw err;
}

/**
 * Jira's hourly allowance for the app (`quota`) or this site's share of it
 * (`share`) is used up: commit the place and the wait, and send the next
 * event with a delay. It is chained in steps of at most 15 minutes until the
 * time has passed. Nothing is deleted and nothing is read again.
 */
function waitFor(state, patch, err) {
  const wait = { until: Number(err.until), why: err.quota ? 'quota' : 'share' };
  return commit(state, { ...patch, wait }, { delay: waitStep(wait.until, now()) });
}

async function fail(state, error) {
  const fresh = await getScanState();
  // Not ours to fail: restarted, cancelled or finished, or another copy of
  // this event has already moved the run on.
  if (!fresh || fresh.run !== state.run || fresh.status !== 'running' || (fresh.seq ?? 0) !== (state.seq ?? 0)) return;
  await setScanState({
    ...fresh,
    status: 'failed',
    error,
    wait: null,
    finishedAt: new Date().toISOString(),
  });
  // Scratch data from a failed run has no further use; do not leave it behind.
  await clearRun(state.run, fresh.groupPages ?? 0, fresh.grantPages ?? 0);
}

// --- roles: which groups grant which product -------------------------------

async function doRoles(state, run) {
  let roles = [];
  const warnings = [...(state.warnings ?? [])];
  try {
    roles = await fetchApplicationRoles(run);
  } catch (err) {
    if (err.status === 401 || err.status === 403 || err.status === 404) warnings.push(NO_ROLES_WARNING);
    else throw err;
  }
  const grants = {}; // groupId -> products
  for (const r of roles) {
    for (const g of r.groups) {
      grants[g.groupId] = [...new Set([...(grants[g.groupId] ?? []), r.name])];
    }
  }
  if (!(await owns(state))) return false;
  // The grants go to pages of their own; one entry per product-granting
  // group would not always fit in the scan record.
  const grantPages = await setGrants(state.run, grants);
  return commit(state, {
    phase: 'groups',
    warnings,
    products: roles.map(({ groups, ...r }) => r),
    grantPages,
    groupCursor: 0,
    groupPages: 0,
    groupCount: 0,
  });
}

// --- groups: every group on the site, empty ones included ------------------

async function doGroups(state, run) {
  const t0 = now();
  let startAt = state.groupCursor ?? 0;
  let pages = state.groupPages ?? 0;
  // A run started by an earlier version carries the grants in its record.
  const grants = state.grants ?? (await getGrants(state.run, state.grantPages ?? 0));
  const collected = [];
  let isLast = false;
  let paused = null;
  for (let i = 0; i < SLICE.groupPages && !overBudget(t0); i++) {
    let page;
    try {
      page = await fetchGroupListPage(startAt, run);
    } catch (err) {
      if (stops(err)) {
        paused = err;
        break;
      }
      throw err;
    }
    for (const g of page.groups) {
      collected.push({
        groupId: g.groupId,
        name: g.name,
        products: grants[g.groupId] ?? [],
        admin: isAdminGroupName(g.name),
        members: 0,
      });
    }
    startAt = page.nextStartAt;
    if (page.isLast) {
      isLast = true;
      break;
    }
  }
  if (!(await owns(state))) return false;
  // Groups go to storage in pages of their own; a few thousand of them would
  // not fit in the scan record. A replayed slice rewrites the same pages.
  for (const page of chunk(collected, GROUP_PAGE)) {
    await setGroupPage(state.run, pages, page);
    pages += 1;
  }
  const patch = {
    groupCursor: startAt,
    groupPages: pages,
    groupCount: (state.groupCount ?? 0) + collected.length,
    phase: isLast ? 'members' : 'groups',
    ...(isLast ? { memberCursor: START_CURSOR, usersFound: 0 } : {}),
  };
  if (paused) return pause(state, patch, paused);
  return commit(state, patch);
}

// --- members: who is in each group -----------------------------------------

/**
 * Walks the stored group pages in order. The cursor names the page, the
 * group within it, the member page to ask for next, and the member count so
 * far for that group; when a group's last member page lands, its count is
 * written into the group page.
 *
 * Every SLICE.memberSaveEvery pages the slice writes what it collected and
 * commits the cursor (without a new event), so a retry after a Jira error
 * reads again only what came after. The group pages it touched are written
 * whole each time, from the copy this slice holds.
 */
async function doMembers(state, run) {
  const t0 = now();
  const cursor = { ...START_CURSOR, ...(state.memberCursor ?? {}) };
  const totalPages = state.groupPages ?? 0;
  const pages = new Map(); // page index -> groups, loaded as the cursor reaches them
  const touched = new Set();
  let collected = [];
  let usersFound = state.usersFound ?? 0;
  let calls = 0;
  let savedAt = 0;
  let paused = null;

  const write = async () => {
    for (const i of touched) await setGroupPage(state.run, i, pages.get(i));
    if (collected.length) await upsertUsers(state.run, collected);
    usersFound += collected.length;
    collected = [];
  };

  while (calls < SLICE.memberPages && cursor.page < totalPages && !overBudget(t0)) {
    if (calls - savedAt >= SLICE.memberSaveEvery) {
      savedAt = calls;
      if (!(await owns(state))) return false;
      await write();
      if (!(await commit(state, { memberCursor: { ...cursor }, usersFound }, { requeue: false }))) return false;
    }
    if (!pages.has(cursor.page)) pages.set(cursor.page, await getGroupPage(state.run, cursor.page));
    const page = pages.get(cursor.page);
    if (cursor.index >= page.length) {
      cursor.page += 1;
      cursor.index = 0;
      cursor.startAt = 0;
      cursor.count = 0;
      continue;
    }
    const g = page[cursor.index];
    let res;
    try {
      res = await fetchGroupMemberPage(g.groupId, cursor.startAt, run);
    } catch (err) {
      if (stops(err)) {
        paused = err;
        break;
      }
      if (err.status === 404) res = { users: [], rawCount: 0, isLast: true }; // deleted since it was listed
      else throw err;
    }
    calls += 1;
    for (const u of res.users) {
      collected.push({ ...u, products: g.products ?? [], groups: [g.groupId] });
    }
    cursor.count += res.rawCount;
    if (res.isLast) {
      page[cursor.index] = { ...g, members: cursor.count };
      touched.add(cursor.page);
      cursor.index += 1;
      cursor.startAt = 0;
      cursor.count = 0;
    } else {
      cursor.startAt = res.nextStartAt;
    }
  }

  if (!(await owns(state))) return false;
  await write();

  const done = cursor.page >= totalPages && !paused;
  const patch = {
    memberCursor: cursor,
    usersFound,
    phase: done ? 'issues' : 'members',
    ...(done ? { issueToken: null, issuePages: 0, issuesScanned: 0, sweepRecent: [] } : {}),
  };
  if (paused) return pause(state, patch, paused);
  return commit(state, patch);
}

// --- issues (sweep) ---------------------------------------------------------

/** The people of the review the sweep has not seen yet (every group member, less those marked active). */
async function notSeenYet(run) {
  const out = new Set();
  for (const batch of chunk(Array.from({ length: SHARDS }, (_, s) => s), 8)) {
    const parts = await Promise.all(batch.map(async (s) => [await getShardUsers(run, s), await getShardActive(run, s)]));
    for (const [users, active] of parts) for (const id of Object.keys(users)) if (!active[id]) out.add(id);
  }
  return out;
}

/**
 * The first pass, newest first. It stops at the last page, at
 * MAX_ISSUE_PAGES, or once its pages stop paying for themselves in points
 * (sweepPays): `sweepRecent` keeps how many people of the review each of the
 * last pages found for the first time. Every SLICE.issueSaveEvery pages the
 * slice writes what it found and commits the cursor (without a new event).
 */
async function doIssues(state, run) {
  const t0 = now();
  let token = state.issueToken ?? null;
  let pages = state.issuePages ?? 0;
  let scanned = state.issuesScanned ?? 0;
  let recent = [...(state.sweepRecent ?? [])];
  let done = false;
  let truncated = false;
  let stopped = false;
  let paused = null;
  let latest = {};
  const unseen = await notSeenYet(state.run);
  const cursor = () => ({ issueToken: token, issuePages: pages, issuesScanned: scanned, sweepRecent: recent });

  // Nobody left to find: nothing a page shows can save a check.
  if (!unseen.size) {
    done = true;
    stopped = true;
  }
  for (let i = 0; !done && i < SLICE.issuePages && !overBudget(t0); i++) {
    if (i > 0 && i % SLICE.issueSaveEvery === 0) {
      if (!(await owns(state))) return false;
      if (Object.keys(latest).length) await markActive(state.run, latest);
      latest = {};
      if (!(await commit(state, cursor(), { requeue: false }))) return false;
    }
    let page;
    try {
      page = await fetchActivityPage(state.days, token, ISSUE_PAGE, run);
    } catch (err) {
      if (stops(err)) {
        paused = err;
        break;
      }
      throw err;
    }
    let found = 0;
    for (const [id, a] of Object.entries(page.activity)) {
      if (!latest[id] || Date.parse(a.at) > Date.parse(latest[id])) latest[id] = a.at;
      if (unseen.delete(id)) found += 1;
    }
    scanned += page.count;
    pages += 1;
    token = page.nextPageToken;
    recent = [...recent, found].slice(-SWEEP_STOP.lookbackPages);

    if (page.isLast) {
      done = true;
    } else if (pages >= MAX_ISSUE_PAGES) {
      done = true;
      truncated = true;
    } else if (!unseen.size || !sweepPays(recent)) {
      done = true;
      stopped = true;
    }
  }

  if (!(await owns(state))) return false;
  if (Object.keys(latest).length) await markActive(state.run, latest);

  const patch = {
    ...cursor(),
    sweepTruncated: Boolean(state.sweepTruncated) || truncated,
    sweepStopped: Boolean(state.sweepStopped) || stopped,
    phase: done ? 'verify' : 'issues',
    ...(done ? { verifyShard: 0, verifyIndex: 0, verified: 0, inactiveFound: 0, unchecked: 0, verifyMode: null, verifyTally: null } : {}),
  };
  if (paused) return pause(state, patch, paused);
  return commit(state, patch);
}

// --- verify -----------------------------------------------------------------

/**
 * Before anyone is checked, run the per-user query once for the person who
 * started the snapshot. If Jira rejects it (400), try without the work-log
 * clauses: the whole run then uses that form and the review says so. If Jira
 * rejects that too, the error is thrown and the snapshot fails with Jira's
 * own message, instead of marking people one by one.
 */
async function probeVerify(state, run) {
  if (!state.startedBy) return 'full';
  try {
    await wasActiveWithin(state.startedBy, state.days, { run });
    return 'full';
  } catch (err) {
    if (err.status !== 400) throw err;
  }
  await wasActiveWithin(state.startedBy, state.days, { worklog: false, run });
  return 'no-worklog';
}

/**
 * One person's check. A 400 is tried once more without the work-log clauses.
 * If Jira still rejects it, the person is "not checked": never active on a
 * guess, never inactive on a guess.
 */
async function checkUser(accountId, days, mode, run, widestFirst) {
  const worklog = mode !== 'no-worklog';
  try {
    return await verifyCandidate(accountId, days, { worklog, run, widestFirst });
  } catch (err) {
    if (err.status !== 400) throw err;
    if (!worklog) return { unchecked: true };
  }
  try {
    return await verifyCandidate(accountId, days, { worklog: false, run, widestFirst });
  } catch (err) {
    if (err.status !== 400) throw err;
    return { unchecked: true };
  }
}

/**
 * Where the people checked so far were found, by the index probeCosts uses
 * (0 active, then each band by its severity), with one guess before anyone
 * is checked: after a first pass that read every work item updated in the
 * window, the people it did not see are most likely long dormant; after a
 * pass that stopped early, more of them are active.
 */
export function startTally(state) {
  const tally = Array.from({ length: PROBES.filter((p) => p > state.days).length + 2 }, () => 0);
  tally[state.sweepTruncated || state.sweepStopped ? 0 : tally.length - 1] = 1;
  return tally;
}

/**
 * For every user the sweep could not vouch for, ask Jira directly. This is
 * exhaustive across all issues the app can see, so it is correct even when
 * the sweep was truncated. Results are kept in the active map: a
 * verified-active user gets `verified`, an inactive one gets their band, one
 * Jira would not answer for gets `unchecked`, so finalize needs no lookups.
 *
 * Each person is asked about narrow first or widest first (walkProbes in
 * lib/jira.js), whichever costs fewer points for the people this run has
 * found so far (`verifyTally`). Both orders give the same answer.
 */
async function doVerify(state, run) {
  const t0 = now();
  let shard = state.verifyShard ?? 0;
  let index = state.verifyIndex ?? 0;
  let verified = state.verified ?? 0;
  let inactiveFound = state.inactiveFound ?? 0;
  let unchecked = state.unchecked ?? 0;
  let checked = 0;
  let paused = null;
  const tally = Array.isArray(state.verifyTally) ? [...state.verifyTally] : startTally(state);
  const costs = { narrow: await probeCosts(state.days, false), widest: await probeCosts(state.days, true) };

  let mode = state.verifyMode ?? null;
  const warnings = [...(state.warnings ?? [])];
  if (!mode) {
    mode = await probeVerify(state, run);
    if (mode === 'no-worklog' && !warnings.includes(NO_WORKLOG_WARNING)) warnings.push(NO_WORKLOG_WARNING);
  }

  const results = {};
  while (shard < SHARDS && checked < SLICE.verifyUsers && !overBudget(t0) && !paused) {
    const users = await getShardUsers(state.run, shard);
    const activeSet = await getShardActive(state.run, shard);
    const ids = Object.keys(users).sort();

    while (index < ids.length && checked < SLICE.verifyUsers && !overBudget(t0)) {
      const accountId = ids[index];
      if (activeSet[accountId]) {
        index += 1;
        continue; // the sweep proved them active, or an earlier slice checked them
      }

      let result;
      try {
        run.check(now, PERSON_MOST);
        result = await checkUser(accountId, state.days, mode, run, widestFirstPays(tally, costs.narrow, costs.widest));
      } catch (err) {
        if (stops(err)) {
          paused = err; // this user is re-verified when the slice resumes
          break;
        }
        throw err;
      }
      index += 1;
      checked += 1;
      verified += 1;
      if (result.unchecked) {
        unchecked += 1;
        results[accountId] = 'unchecked';
      } else if (result.active) {
        results[accountId] = 'verified';
        tally[0] += 1;
      } else {
        inactiveFound += 1;
        results[accountId] = `inactive:${result.bucket}|${result.label}|${result.severity}`;
        if (result.severity > 0 && result.severity < tally.length) tally[result.severity] += 1;
      }
    }

    if (index >= ids.length && !paused) {
      shard += 1;
      index = 0;
    }
  }

  if (!(await owns(state))) return false;
  if (Object.keys(results).length) await markActive(state.run, results);

  const done = shard >= SHARDS && !paused;
  const patch = {
    verifyShard: shard,
    verifyIndex: index,
    verified,
    inactiveFound,
    unchecked,
    verifyMode: mode,
    verifyTally: tally,
    warnings,
    phase: done ? 'finalize' : 'verify',
  };
  if (paused) return pause(state, patch, paused);
  return commit(state, patch);
}

/** Pure: an active-map value -> the activity facts for a row. */
export function activityOf(value) {
  if (!value) return { active: false };
  if (value === 'verified') return { active: true };
  if (value === 'unchecked') return { active: false, unchecked: true };
  if (String(value).startsWith('inactive:')) {
    const [bucket, label, severity] = String(value).slice('inactive:'.length).split('|');
    return { active: false, bucket, label, severity: Number(severity) || 0 };
  }
  return { active: true, at: value }; // an ISO timestamp from the sweep
}

// --- finalize ---------------------------------------------------------------

async function doFinalize(state) {
  const groupsAll = {};
  for (let i = 0; i < (state.groupPages ?? 0); i++) {
    for (const g of await getGroupPage(state.run, i)) {
      groupsAll[g.groupId] = { name: g.name, products: g.products ?? [], admin: Boolean(g.admin), members: g.members ?? 0 };
    }
  }

  const rows = [];
  for (const batch of chunk(Array.from({ length: SHARDS }, (_, s) => s), 8)) {
    const parts = await Promise.all(batch.map(async (s) => [await getShardUsers(state.run, s), await getShardActive(state.run, s)]));
    for (const [users, active] of parts) {
      for (const [accountId, u] of Object.entries(users)) {
        rows.push(buildRow(accountId, u, groupsAll, activityOf(active[accountId])));
      }
    }
  }

  // What changed since the last completed review: each row carries its own
  // flags, and the record keeps the counts and a capped list.
  const previous = (await listReviews()).find((m) => m.status === 'complete' && m.id !== state.run) ?? null;
  const previousRows = previous ? await getReviewRows(previous.id) : null;
  const sorted = previous ? flagChanges(sortRows(rows), previousRows) : sortRows(rows);
  const changes = previous ? diffReviews(sorted, previousRows) : null;
  const groups = groupSummary(groupsAll, sorted);
  const uncheckedRows = sorted.filter((r) => r.unchecked).length;

  const meta = {
    id: state.run,
    status: 'open',
    startedAt: state.startedAt,
    startedBy: state.startedBy ?? null,
    // The personal data report cleared the starter while this ran: their account was closed.
    ...(state.startedByClosed && !state.startedBy ? { startedByClosed: true } : {}),
    days: state.days,
    generatedAt: new Date().toISOString(),
    counts: {
      users: sorted.length,
      admins: sorted.filter((r) => r.admin).length,
      inactive: sorted.filter((r) => !r.active && !r.unchecked).length,
      unchecked: uncheckedRows,
      noAccess: sorted.filter((r) => !(r.products ?? []).length).length,
    },
    products: state.products ?? [],
    previousReviewId: previous?.id ?? null,
    previousCompletedAt: previous?.completedAt ?? null,
    changes,
    issuesScanned: state.issuesScanned ?? 0,
    verified: state.verified ?? 0,
    sweepTruncated: Boolean(state.sweepTruncated),
    // The first pass stopped when its pages no longer paid for themselves (sweepPays).
    sweepStopped: Boolean(state.sweepStopped),
    warnings: [
      ...(state.warnings ?? []),
      ...(state.sweepTruncated ? [SWEEP_TRUNCATED_WARNING] : []),
      ...(uncheckedRows ? [uncheckedWarning(uncheckedRows)] : []),
    ],
  };

  // Publish only while this invocation still owns the run. A second copy of
  // the event must not rebuild the review from scratch data that the first
  // copy has started to delete.
  if (!(await owns(state))) return false;
  await saveReview(meta, sorted, groups);

  // The scratch data goes only after the run is marked complete. A retry of
  // this slice therefore finds either all of it or a finished run.
  const done = await commit(state, { status: 'complete', phase: 'done', finishedAt: meta.generatedAt, reviewId: meta.id }, { requeue: false });
  if (done) await clearRun(state.run, state.groupPages ?? 0, state.grantPages ?? 0);
  return done;
}
