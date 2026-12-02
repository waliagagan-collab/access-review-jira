import api, { route } from '@forge/api';
import { isClosedAccount } from './review.js';
import { spend, isQuotaRefusal, quotaFrom, nextHour, QuotaError } from './hourly-limit.js';

/**
 * Every Jira read the app makes, and every rule about what counts as
 * "active", lives in this file. That rule is the product's central claim and
 * the thing customers will argue with, so it stays explicit and in one place.
 *
 * Two layers:
 *   1. A cheap SWEEP over recently-updated issues proves most users active
 *      and gives the date they were last seen.
 *   2. A per-user VERIFY query runs for everyone the sweep did not see. It
 *      covers every kind of update, comments included, so a wrong answer
 *      can't come from the sweep being partial.
 */

// ---------------------------------------------------------------------------
// Transport
// ---------------------------------------------------------------------------

const HEADERS = { Accept: 'application/json' };

/**
 * `route` encodes each interpolated query value itself, so values must be
 * passed RAW. A URLSearchParams instance is passed through verbatim, which is
 * the one safe way to build a multi-parameter query string.
 */
export function searchParams(obj) {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined && v !== null && v !== '') p.set(k, String(v));
  }
  return p;
}

function explain(status, body) {
  const detail = body?.errorMessages?.length
    ? ` — ${body.errorMessages.join('; ')}`
    : '';
  if (status === 401 || status === 403) {
    return `Jira refused the request (${status}). The app may be waiting for an update to be approved: open Jira → Apps → Manage apps, update Access Review if an update is offered, then start the review again.${detail}`;
  }
  if (status === 400) return `Jira rejected the query (400)${detail}`;
  return `Jira returned ${status}${detail}`;
}

/**
 * Before a request of a snapshot: is there room in this site's share for the
 * most it can cost (ShareError when not), and has Jira not said that the
 * app's hourly allowance is nearly gone (then the snapshot waits for the next
 * hour, and what is left is for people using the page). Screen reads are only
 * counted, never refused here.
 */
function before(run, most) {
  if (!run || run.kind === 'screen' || !most) return;
  run.check(Date.now, most);
  if (run.low()) throw new QuotaError(nextHour(Date.now()), Date.now());
}

/**
 * One read. `run` is the hourly-limit meter of the work it belongs to
 * (lib/hourly-limit.js): every answer is counted on it and handed to it, and
 * the hourly refusal comes out as a QuotaError, which is never retried here.
 * A short "slow down" 429 is still a `rateLimited` error with the pause Jira
 * asks for.
 */
async function getJson(path, run = null, most = 0) {
  before(run, most);
  let res;
  try {
    res = await api.asApp().requestJira(path, { headers: HEADERS });
  } catch (err) {
    // No response at all: a dropped connection or platform hiccup. Retry.
    err.retryable = true;
    throw err;
  }

  if (!res.ok) spend(run, path, 'GET', null);
  if (run) run.signal(res);
  else if (isQuotaRefusal(res)) throw new QuotaError(quotaFrom(res, Date.now())?.until ?? nextHour(Date.now()), Date.now());
  if (res.status === 429) {
    const err = new Error('Rate limited by Jira');
    err.rateLimited = true;
    err.retryAfter = Math.max(1, Number(res.headers.get('Retry-After')) || 5);
    throw err;
  }
  if (!res.ok) {
    let body = null;
    try {
      body = await res.json();
    } catch {
      /* non-JSON error body */
    }
    const err = new Error(explain(res.status, body));
    err.status = res.status;
    // A 5xx is Jira having a moment, not a reason to abandon a scan.
    err.retryable = res.status >= 500;
    throw err;
  }
  const data = await res.json();
  spend(run, path, 'GET', data);
  return data;
}

/**
 * The most each read can cost, in Jira's points: 1 for the request, 1 for
 * each work item, 2 for each user, group or role (lib/hourly-limit.js).
 */
const ROLES_MOST = 1 + 2 * 20; // a site has a handful of application roles
export const PROBE_MOST = 1 + 1; // a per-user search asks for one work item

// ---------------------------------------------------------------------------
// Who holds a seat
// ---------------------------------------------------------------------------

/**
 * Pure: /applicationrole rows -> the products whose seats we audit.
 * `userCount` is Atlassian's own "users counting against your license".
 */
export function normaliseRoles(rows) {
  return (Array.isArray(rows) ? rows : [])
    .filter((r) => r?.key && r?.defined !== false)
    .map((r) => ({
      key: r.key,
      name: r.name ?? r.key,
      userCount: Number.isFinite(r.userCount) ? r.userCount : null,
      numberOfSeats: Number.isFinite(r.numberOfSeats) ? r.numberOfSeats : null,
      hasUnlimitedSeats: Boolean(r.hasUnlimitedSeats),
      groups: (r.groupDetails ?? [])
        .filter((g) => g?.groupId)
        .map((g) => ({ groupId: g.groupId, name: g.name ?? g.groupId })),
    }))
    .filter((r) => r.groups.length > 0);
}

export const fetchApplicationRoles = async (run) =>
  normaliseRoles(await getJson(route`/rest/api/3/applicationrole`, run, ROLES_MOST));

/**
 * Pure: raw user rows -> seat-consuming accounts.
 * accountType 'app' (bots, Connect) and 'customer' (JSM portal-only) never
 * consume a product seat, so counting them would overstate the bill.
 */
export function filterLicensedUsers(batch) {
  // Only the account ID is kept. Names and emails are looked up live when a
  // report is read (see fetchUsersBulk), so nothing personal beyond the ID
  // is ever written to storage.
  return (Array.isArray(batch) ? batch : [])
    .filter((u) => u?.active === true && u?.accountType === 'atlassian' && u?.accountId)
    .map((u) => ({ accountId: u.accountId }));
}

const BULK_PAGE = 100; // /user/bulk accepts up to 200 IDs; 100 keeps URLs short
const BULK_CONCURRENCY = 5;

/**
 * Resolve display names and emails for account IDs at read time. The result
 * always reflects current profiles and privacy settings, and it means no
 * name or email is ever written to storage. The marker of a closed account
 * is not an account, so Jira is never asked about one. `run`: the screen
 * read it is counted on (2 points a person).
 */
export async function fetchUsersBulk(accountIds, run = null) {
  const ids = [...new Set((accountIds ?? []).filter((id) => id && !isClosedAccount(id)))];
  const chunks = [];
  for (let i = 0; i < ids.length; i += BULK_PAGE) chunks.push(ids.slice(i, i + BULK_PAGE));
  const out = {};
  const fetchChunk = async (chunk) => {
    const params = new URLSearchParams();
    for (const id of chunk) params.append('accountId', id);
    params.set('maxResults', String(BULK_PAGE));
    const body = await getJson(route`/rest/api/3/user/bulk?${params}`, run);
    for (const u of body?.values ?? []) {
      if (u?.accountId) {
        out[u.accountId] = {
          displayName: u.displayName ?? '(unknown)',
          email: u.emailAddress ?? null,
        };
      }
    }
  };
  for (let i = 0; i < chunks.length; i += BULK_CONCURRENCY) {
    await Promise.all(chunks.slice(i, i + BULK_CONCURRENCY).map(fetchChunk));
  }
  return out;
}

const GROUP_PAGE = 50; // hard API maximum for /group/member

/** One page of a group's members. `rawCount` counts every active account, bots included. */
export async function fetchGroupMemberPage(groupId, startAt, run) {
  const params = searchParams({ groupId, startAt, maxResults: GROUP_PAGE });
  const body = await getJson(route`/rest/api/3/group/member?${params}`, run, 1 + 2 * GROUP_PAGE);
  const values = body?.values ?? [];
  return {
    users: filterLicensedUsers(values),
    rawCount: values.length,
    // Jira says when a page is the last one. A short page is not proof of it
    // (the API may hand back fewer than asked for), so only an empty page ends
    // the listing on its own, and the next page starts where this one ended.
    isLast: Boolean(body?.isLast) || values.length === 0,
    nextStartAt: startAt + values.length,
  };
}

const GROUP_LIST_PAGE = 100;

/**
 * One page of every group on the site, including empty ones. The user export
 * in Atlassian Administration leaves empty groups out; a review must not.
 * The list gives each group's ID and name only, not how many members it has,
 * so every group's members are read, empty ones included.
 */
export async function fetchGroupListPage(startAt, run) {
  const params = searchParams({ startAt, maxResults: GROUP_LIST_PAGE });
  const body = await getJson(route`/rest/api/3/group/bulk?${params}`, run, 1 + 2 * GROUP_LIST_PAGE);
  const values = body?.values ?? [];
  return {
    groups: values.filter((g) => g?.groupId).map((g) => ({ groupId: g.groupId, name: g.name ?? g.groupId })),
    isLast: Boolean(body?.isLast) || values.length === 0,
    nextStartAt: startAt + values.length,
  };
}

// ---------------------------------------------------------------------------
// Sweep: what has happened recently, and who did it
// ---------------------------------------------------------------------------

const epoch = (iso) => {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : t;
};

/**
 * Pure reducer: a page of issues -> { accountId -> { at, via } }.
 *
 * Only things a person DID count, and only inside the window (`since`).
 * Being assigned is done TO you — the changelog records who did the
 * assigning — so the assignee field alone is not a signal. The same goes for
 * the reporter when someone else raised the issue: the reporter counts only
 * when it is also the creator. The creator is stamped at `created`, which is
 * when that person acted, never at `updated`, which may be someone else's edit.
 *
 * The window matters: a recently updated issue carries the names of people
 * who touched it long ago. Without the cut-off, a colleague who left two
 * years ago would look active every time someone edits an old ticket they
 * once commented on — the exact person this report exists to find.
 *
 * The search returns only the most recent part of a busy issue's history and
 * comments (Jira caps both per issue), so the sweep can miss someone. That is
 * why it only ever proves activity; the per-user query decides inactivity.
 */
export function reduceIssues(issues, since) {
  const activity = {};
  const floor = Number.isFinite(since) ? since : -Infinity;

  const mark = (person, at, via) => {
    const id = person?.accountId;
    const ts = id && at ? epoch(at) : null;
    if (ts === null || ts < floor) return;
    const prev = activity[id];
    if (!prev || ts > prev.ts) activity[id] = { at, via, ts };
  };

  for (const issue of issues ?? []) {
    const f = issue?.fields ?? {};

    for (const h of issue?.changelog?.histories ?? []) {
      mark(h?.author, h?.created, 'edited an issue');
    }
    for (const w of f.worklog?.worklogs ?? []) {
      mark(w?.author, w?.started ?? w?.created, 'logged work');
      mark(w?.updateAuthor, w?.updated, 'logged work');
    }
    for (const c of f.comment?.comments ?? []) {
      mark(c?.author, c?.created, 'commented');
      mark(c?.updateAuthor, c?.updated, 'commented');
    }
    mark(f.creator, f.created, 'created an issue');
    if (f.reporter?.accountId && f.reporter.accountId === f.creator?.accountId) {
      mark(f.reporter, f.created, 'reported an issue');
    }
  }

  for (const entry of Object.values(activity)) delete entry.ts;
  return activity;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** Start of the audit window, matching JQL's `updated >= -Nd`. */
export const windowStart = (days, at = Date.now()) => at - Number(days) * DAY_MS;

export const buildSweepJql = (days) =>
  `updated >= -${Number(days)}d ORDER BY updated DESC`;

/** One page of recent issue activity: 1 point and 1 for each work item. */
export async function fetchActivityPage(days, nextPageToken, pageSize, run) {
  const params = searchParams({
    jql: buildSweepJql(days),
    maxResults: pageSize,
    fields: 'creator,reporter,created,comment,worklog',
    expand: 'changelog',
    // Work in a project that was archived later still counts.
    includeArchivedProjects: true,
    nextPageToken,
  });
  const body = await getJson(route`/rest/api/3/search/jql?${params}`, run, 1 + Number(pageSize));
  const issues = body?.issues ?? [];
  return {
    activity: reduceIssues(issues, windowStart(days)),
    count: issues.length,
    nextPageToken: body?.nextPageToken ?? null,
    isLast: Boolean(body?.isLast) || !body?.nextPageToken,
  };
}

// ---------------------------------------------------------------------------
// Verify: an exhaustive per-user check that does not depend on the sweep
// ---------------------------------------------------------------------------

/**
 * Pure. Every clause is something the user DID, scoped to the window.
 * `startOfDay(-Nd)` rather than a bare `-Nd` because the CHANGED predicate
 * is documented against date functions.
 *
 * JQL's CHANGED BY works on exactly six fields — status, assignee, priority,
 * resolution, fix version and reporter. `updatedBy()` covers the rest: it
 * finds issues the user created, commented on or edited in any field within
 * the range. Being named reporter by someone else is not a clause: that is
 * done TO the user.
 *
 * `worklog: false` leaves out the two work-log clauses. Jira rejects the
 * whole query when those fields are not available on a site (time tracking
 * off or hidden), and the query is still useful without them.
 */
export const CHANGED_FIELDS = ['status', 'assignee', 'priority', 'resolution', 'fixVersion', 'reporter'];

export function buildUserActivityJql(accountId, days, { worklog = true } = {}) {
  const id = JSON.stringify(String(accountId));
  const n = Number(days);
  return [
    ...CHANGED_FIELDS.map((f) => `${f} CHANGED BY ${id} AFTER startOfDay(-${n}d)`),
    `issue in updatedBy(${id}, "-${n}d")`,
    ...(worklog ? [`worklogAuthor = ${id} AND worklogDate >= -${n}d`] : []),
    `creator = ${id} AND created >= -${n}d`,
  ]
    .map((c) => `(${c})`)
    .join(' OR ');
}

/**
 * true if the user did anything in Jira within `days`, across all issues the
 * app can see. 2 points when it finds a work item, 1 when it finds none.
 * `options`: `worklog` (see buildUserActivityJql) and `run`, the meter.
 */
export async function wasActiveWithin(accountId, days, options = {}) {
  const params = searchParams({
    jql: buildUserActivityJql(accountId, days, options),
    maxResults: 1,
    fields: 'id',
    includeArchivedProjects: true,
  });
  const body = await getJson(route`/rest/api/3/search/jql?${params}`, options.run ?? null, PROBE_MOST);
  return (body?.issues ?? []).length > 0;
}

/**
 * Pure. Given the audit window and the wider probes that came back inactive
 * or active, name the dormancy band. Severity sorts the report: the longer
 * dormant, the higher up.
 */
export const PROBES = [180, 365];

export function classifyDormancy(days, probeResults) {
  const wider = PROBES.filter((p) => p > days);
  // The band's lower bound is the last probe that found nothing: inactive in
  // 90 and in 180 but active in 365 means 180–365 days, not 90–365.
  let floor = days;
  for (let i = 0; i < wider.length; i++) {
    const p = wider[i];
    if (probeResults[p] === true) {
      return { bucket: `${floor}-${p}`, label: `${floor}–${p} days`, severity: i + 1 };
    }
    floor = p;
  }
  return {
    bucket: `over-${floor}`,
    label: floor >= 365 ? 'Over a year, or never' : `Over ${floor} days`,
    severity: wider.length + 1,
  };
}

/**
 * The order of the probes for one person. `ask(days)` answers whether the
 * person did anything in that many days.
 *
 * Narrow first (the default): the audit window, then each wider probe until
 * one finds something.
 *
 * Widest first: the widest probe, then as narrow first. Every clause of the
 * query only widens with the window, so nothing in the widest window means
 * nothing in any narrower one: the person lands in the same band ("Over a
 * year, or never") for one search instead of three. When the widest window
 * does find something, the narrower probes run as before and give the same
 * band, at a higher price; the worker picks the order that costs less for
 * the people it is finding (see probeCosts).
 */
export async function walkProbes(days, widestFirst, ask) {
  const wider = PROBES.filter((p) => p > days);
  const probeResults = {};
  if (widestFirst && wider.length) {
    const widest = wider[wider.length - 1];
    if (!(await ask(widest))) {
      for (const p of wider) probeResults[p] = false;
      return { active: false, ...classifyDormancy(days, probeResults) };
    }
    probeResults[widest] = true;
  }
  if (await ask(days)) return { active: true };
  for (const p of wider) {
    if (probeResults[p] !== undefined) break; // the widest window found something
    probeResults[p] = await ask(p);
    if (probeResults[p]) break; // found the band; no need to look wider
  }
  return { active: false, ...classifyDormancy(days, probeResults) };
}

/**
 * Runs the probes for a candidate the sweep could not vouch for.
 * `options`: `worklog`, `run` (the meter) and `widestFirst` (walkProbes).
 */
export async function verifyCandidate(accountId, days, { widestFirst = false, ...options } = {}) {
  return walkProbes(days, widestFirst, (p) => wasActiveWithin(accountId, p, options));
}

/**
 * Pure: the points one person's check costs in each order, by where the
 * person is found. Index 0: active in the window; index i: first found by
 * the i-th wider probe; the last index: found nowhere. That index is also
 * the severity of the person's band (classifyDormancy), and 0 when active.
 * A search that finds a work item costs 2 points, one that finds none 1.
 */
export async function probeCosts(days, widestFirst) {
  const windows = [Number(days), ...PROBES.filter((p) => p > days)];
  const out = [];
  for (let level = 0; level <= windows.length; level++) {
    let points = 0;
    await walkProbes(days, widestFirst, async (p) => {
      const found = level < windows.length && p >= windows[level];
      points += found ? 2 : 1;
      return found;
    });
    out.push(points);
  }
  return out;
}

/**
 * Pure: should the next person be asked about the widest window first? Yes
 * when that order costs fewer points for the people found so far (`tally`:
 * how many at each index of probeCosts). A tie keeps the narrow order.
 */
export function widestFirstPays(tally, narrow, widest) {
  let a = 0;
  let b = 0;
  (tally ?? []).forEach((n, i) => {
    a += (Number(n) || 0) * (narrow[i] ?? 0);
    b += (Number(n) || 0) * (widest[i] ?? 0);
  });
  return b < a;
}
