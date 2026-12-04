/**
 * Atlassian's hourly limit, in one file an app copies to `src/lib/hourly-limit.js`.
 *
 * The rule (developer.atlassian.com/cloud/jira/platform/rate-limiting and the
 * Confluence page of the same name, read 1 Dec 2026): every request an app's
 * backend makes to Jira or Confluence costs 1 point, plus 1 for each object in
 * the answer (work item, page, space, project, anything else), plus 2 for each
 * user, group, role or permission. A write costs 1. An app has 65,000 points an
 * hour for all the sites that use it together. When they are gone every request
 * is refused (429) until the next full hour, UTC.
 *
 * What this file gives an app:
 *   - reading a response: is this 429 the hourly limit or a short "slow down",
 *     how long to wait, what is left of the pool (isQuotaRefusal, quotaFrom);
 *   - counting: what a request cost, as Atlassian's page counts it (costOf);
 *   - a share per site per clock hour, kept in the site's storage, so one site
 *     cannot use the whole pool (readSpent, addSpent, leftFor, meter);
 *   - waiting: how long to sleep before the next look, and the words for the
 *     screen (waitStep, waitMessage, busyMessage);
 *   - remembering for two minutes that a person is an administrator, so a
 *     status poll does not pay for the check every few seconds (recallAdmin,
 *     rememberAdmin).
 *
 * Nothing here calls Forge. Storage is handed in as `st`:
 *   st.get(key) -> value or undefined
 *   st.set(key, value, { ttl: { value, unit: 'SECONDS' } })   (ttl may be ignored)
 * so every rule runs under plain Node and is tested there.
 */
import { createHash } from 'node:crypto';

/** All sites together, per hour, unless Atlassian gives the app a quota per site. */
export const POOL_POINTS = 65_000;

/**
 * A site's share of the pool for one clock hour, by kind of work:
 *   scan        work an administrator started and is waiting for;
 *   background  work that starts by itself (a schedule, an event);
 *   screen      what opening and using the app's pages reads.
 * `site` is the ceiling for everything together. Three sites scanning in the
 * same hour use 60,000 of the 65,000; work that starts by itself gets less,
 * because many sites can start it in the same hour.
 */
export const SHARES = Object.freeze({ site: 24_000, scan: 20_000, background: 6_000 });

const HOUR_MS = 3_600_000;
export const hourOf = (ms) => Math.floor(ms / HOUR_MS);
/** When the allowance starts again: the next full hour (UTC), a little after. */
export const nextHour = (ms) => (hourOf(ms) + 1) * HOUR_MS + 20_000;

const header = (res, name) => {
  try {
    return res?.headers?.get?.(name) ?? null;
  } catch {
    return null;
  }
};

/** Why the product answered 429, as its header says it (letters and dashes only). */
export function limitReason(res) {
  return String(header(res, 'RateLimit-Reason') ?? header(res, 'X-RateLimit-Reason') ?? '')
    .toLowerCase()
    .replace(/[^a-z-]/g, '')
    .slice(0, 60);
}

const QUOTA_REASON = /quota|global-based|tenant-based/;

/**
 * True when a 429 means the hourly allowance is used up (the app's, or the
 * site's own), not a short "slow down". Jira names it `jira-quota-global-based`
 * or `jira-quota-tenant-based`; Confluence's page uses `conf-global-based`,
 * `conf-tenant-based` and `confluence-quota-global-based`. A 429 with no reason
 * that asks for a wait of more than five minutes is taken as the hourly limit
 * too: a burst limit asks for seconds.
 */
export function isQuotaRefusal(res) {
  if (res?.status !== 429) return false;
  const reason = limitReason(res);
  if (reason) return QUOTA_REASON.test(reason);
  const policy = String(header(res, 'RateLimit') ?? '');
  if (/quota[^,]*;\s*r=0\b/i.test(policy)) return true;
  return Number(header(res, 'Retry-After')) > 300;
}

/** How long a 429 asks to wait, in milliseconds (`fallbackMs` when it does not say). Never more than an hour. */
export function retryAfterMs(res, fallbackMs = 5000) {
  const asked = Number(header(res, 'Retry-After'));
  return asked > 0 ? Math.min(asked, 3600) * 1000 : fallbackMs;
}

/**
 * What a response says about the hourly allowance, or null when it says
 * nothing: `{ until, left }`. `left` is 0 on a refusal, a number once the
 * product starts naming what is left (under about a fifth), null when it only
 * says "near the limit".
 */
export function quotaFrom(res, now) {
  if (isQuotaRefusal(res)) {
    const asked = Number(header(res, 'Retry-After'));
    return { until: asked > 0 ? now + Math.min(asked, 3600) * 1000 : nextHour(now), left: 0 };
  }
  const line = String(header(res, 'RateLimit') ?? '');
  for (const part of line.split(',')) {
    if (!/quota/i.test(part)) continue;
    const r = /;\s*r=(\d+)/.exec(part);
    if (!r) continue;
    const t = /;\s*t=(\d+)/.exec(part);
    return { until: t ? now + Math.min(Number(t[1]), 3600) * 1000 : nextHour(now), left: Number(r[1]) };
  }
  if (String(header(res, 'X-RateLimit-NearLimit') ?? '').toLowerCase() === 'true') return { until: nextHour(now), left: null };
  return null;
}

/**
 * A site's own quota, when a response names one
 * (`RateLimit-Policy: "tenant-app-quota";q=120000;w=3600`). 0 when the policy
 * names only the shared pool, null when the response says nothing.
 */
export function tenantQuotaFrom(res) {
  const line = String(header(res, 'RateLimit-Policy') ?? '');
  if (!line) return null;
  for (const part of line.split(',')) {
    if (!/tenant-app-quota/i.test(part)) continue;
    const q = /;\s*q=(\d+)/.exec(part);
    if (q) return Number(q[1]);
  }
  return /global-app-quota/i.test(line) ? 0 : null;
}

/** The product's hourly allowance for the app is used up. Asking again before `until` cannot help. */
export class QuotaError extends Error {
  constructor(until, now = Date.now()) {
    super('The hourly limit for this app is used up');
    this.name = 'QuotaError';
    this.status = 429;
    this.quota = true;
    this.rateLimited = true;
    this.until = until;
    this.waitMs = Math.max(0, until - now);
    this.retryAfter = Math.max(1, Math.ceil(this.waitMs / 1000));
  }
}

/** This site has used its own share of the hour. The work carries on at `until`. */
export class ShareError extends Error {
  constructor(until, now = Date.now()) {
    super('This site has used its share of the hourly limit for this app');
    this.name = 'ShareError';
    this.share = true;
    this.until = until;
    this.waitMs = Math.max(0, until - now);
    this.retryAfter = Math.max(1, Math.ceil(this.waitMs / 1000));
  }
}

/** True for either reason to stop reading until the hour turns. */
export const mustWait = (err) => Boolean(err && (err.quota || err.share));

// Reads that are sent as POST. Everything else that is not a GET is a write.
const READS_BY_POST =
  /\/search\/jql|\/search\/approximate-count|\/changelog\/bulkfetch|\/jql\/(parse|match)|\/worklog\/list|\/permissions?\/check|\/issue\/bulkfetch|\/expression\/eval|\/user\/bulk\/migration|\/graphql/;

// Paths whose answers are users, groups, roles or permissions: 2 points each.
const IDENTITY =
  /\/(users?|groups?|member|members|memberof|membersByGroupId|role|roles|roledetails|permissions?|mypermissions|permissionscheme|applicationrole|customer|restriction|restrictions)(\/|$)/i;

// Where an answer keeps its list, most specific first.
const LISTS = ['issues', 'values', 'results', 'worklogs', 'comments', 'members', 'users', 'groups', 'records', 'projects', 'issueChangeLogs', 'queries', 'restrictions'];

const pathOnly = (path) => {
  const p = String(path?.value ?? path ?? '');
  const q = p.indexOf('?');
  return q < 0 ? p : p.slice(0, q);
};

/** How many objects an answer holds, as far as its top level shows. */
export function objectsIn(data) {
  if (data === null || typeof data !== 'object') return 0;
  if (Array.isArray(data)) return data.length;
  const named = LISTS.find((name) => Array.isArray(data[name]));
  if (named) return data[named].length;
  if (data.permissions && typeof data.permissions === 'object' && !Array.isArray(data.permissions)) return Object.keys(data.permissions).length;
  let longest = -1;
  for (const value of Object.values(data)) if (Array.isArray(value) && value.length > longest) longest = value.length;
  if (longest >= 0) return longest;
  if (typeof data.count === 'number' && Object.keys(data).length <= 2) return 0; // a bare count
  return 1;
}

/**
 * What a request cost, as Atlassian's page counts it: 1 for the request, 1
 * for each object in the answer, 2 for each user, group, role or permission,
 * and only the 1 for a write. The product does not say what a request cost,
 * so this is the app's own count; it errs on the high side. Objects nested
 * inside an object (a user inside a work item) are not counted: Atlassian's
 * page does not say whether they are.
 */
export function costOf(path, method, data) {
  const p = pathOnly(path);
  const write = String(method ?? 'GET').toUpperCase() !== 'GET' && !READS_BY_POST.test(p);
  if (write) return 1;
  return 1 + objectsIn(data) * (IDENTITY.test(p) ? 2 : 1);
}

/**
 * Counts what one run (a slice of a scan, a sync, a screen call) spends.
 * `left`: what the site may still spend this hour for this kind of work.
 *   m.add(points)   count a request that was made
 *   m.left()        points this run may still spend
 *   m.fits(most)    is there room for a request that can cost `most`
 *   m.check(now)    throws ShareError when nothing is left
 */
export function meter({ left = Infinity, until = null } = {}) {
  const limit = Number.isFinite(Number(left)) ? Math.max(0, Number(left)) : Infinity;
  const m = {
    spent: 0,
    limit,
    add(n) {
      const points = Number(n) > 0 ? Number(n) : 0;
      m.spent += points;
      return points;
    },
    left: () => Math.max(0, m.limit - m.spent),
    fits: (most = 1) => m.spent + (Number(most) > 0 ? Number(most) : 0) <= m.limit,
    check(now = Date.now, most = 1) {
      if (!m.fits(most)) throw new ShareError(until ?? nextHour(now()), now());
    },
  };
  return m;
}

/** Counts a finished request on `m` (when there is one) and answers what it cost. */
export function spend(m, path, method, data) {
  const cost = costOf(path, method, data);
  m?.add(cost);
  return cost;
}

export const SPENT_KEY = 'hourly-limit:spent';
const SPENT_TTL = { value: 7200, unit: 'SECONDS' };
const whole = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.floor(Number(v)) : 0);
const KINDS = ['scan', 'background', 'screen'];

/** The shares for a site: `shares` on the shared pool, a part of the site's own quota when it has one. */
export function sharesFor(tenantQ, shares = SHARES) {
  const q = whole(tenantQ);
  if (q > POOL_POINTS) {
    const own = Math.min(q, 500_000);
    return { site: Math.floor(own * 0.8), scan: Math.floor(own * 0.7), background: Math.floor(own * 0.3), tenant: true };
  }
  return { site: whole(shares.site), scan: whole(shares.scan), background: whole(shares.background), tenant: false };
}

/**
 * The count as stored, read once: the numbers of the current clock hour, and the marks of the
 * last few additions (see addSpent). `answered` is false when storage did not answer.
 */
async function loadSpent(st, t, key) {
  const hour = hourOf(t);
  let saved = null;
  let answered = true;
  try {
    saved = await st.get(key);
  } catch {
    // Storage did not answer: count from nothing rather than stop the work.
    answered = false;
  }
  const same = saved && Number(saved.hour) === hour;
  const out = { hour, tenantQ: whole(saved?.tenantQ), until: same && Number(saved.until) > t ? Number(saved.until) : 0 };
  for (const kind of KINDS) out[kind] = same ? whole(saved[kind]) : 0;
  const marks = same && Array.isArray(saved.marks) ? saved.marks.filter((m) => Number.isSafeInteger(m)).slice(0, MARKS_KEPT) : [];
  return { out, marks, answered };
}

/** What this site has spent in the current clock hour: `{ hour, scan, background, screen, tenantQ, until }`. */
export async function readSpent(st, now, key = SPENT_KEY) {
  return (await loadSpent(st, typeof now === 'function' ? now() : now, key)).out;
}

/** The count keeps the marks of this many additions. */
const MARKS_KEPT = 8;
/** An addition that another writer wrote over is added again at most this many times in all. */
const ADD_TRIES = 3;
/**
 * How long work that can wait (a scan, background work) lets its write settle before it reads the
 * count back, in milliseconds. A page's own calls ('screen') do not wait. A test may set it lower.
 */
export const tuning = { settleMs: 60 };
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const sameCount = (a, b) => KINDS.every((k) => a.out[k] === b.out[k]) && a.out.hour === b.out.hour && a.marks.join() === b.marks.join();

/**
 * Adds what was spent. `extra`:
 *   tenantQ  the site's own quota, when a response named one (0 clears it)
 *   until    the product said the pool is used up, or nearly, until then
 *
 * The count is one record with only get and set, so two functions that add at the same moment
 * both read the same number, and the second write would drop the first one's points. Each
 * addition therefore leaves a mark, a random whole number, in the record, and the record carries
 * the marks of the last few additions along. After writing, the record is read once more:
 *   - the mark is there: the addition is in the count, whoever wrote last;
 *   - the record is another writer's and the mark is not there: that writer read before this
 *     addition and wrote over it, so it is added again, on top of what is stored now;
 *   - the record is exactly what was read before the write: storage has not shown the write yet,
 *     or does not keep it. Nothing is added again: counting twice would be the worse mistake.
 * A writer that read before this addition can still write after the read back, and then the
 * points are lost. Work that can wait makes that rare by reading back a moment later
 * (`tuning.settleMs`); a page's call reads back at once, and its additions are small. The count
 * is a guide, not a ledger. The marks say nothing about anyone.
 */
export async function addSpent(st, now, points, kind = 'scan', extra = {}, key = SPENT_KEY) {
  const n = whole(points);
  const hasQ = extra.tenantQ !== undefined && extra.tenantQ !== null;
  const hasUntil = Number(extra.until) > 0;
  if (!n && !hasQ && !hasUntil) return null;
  const clock = typeof now === 'function' ? now : () => now;
  const mark = 1 + Math.floor(Math.random() * 2_000_000_000);
  const settle = kind === 'screen' ? 0 : Math.max(0, Number(tuning.settleMs) || 0);
  let next = null;
  for (let attempt = 0; attempt < ADD_TRIES; attempt++) {
    const before = await loadSpent(st, clock(), key);
    // Written over, and then carried along by a writer that had read it in time: it is in the count.
    if (attempt > 0 && before.marks.includes(mark)) break;
    const cur = before.out;
    next = { hour: cur.hour };
    for (const k of KINDS) next[k] = cur[k] + (k === kind ? n : 0);
    const q = hasQ ? whole(extra.tenantQ) : cur.tenantQ;
    if (q) next.tenantQ = q;
    const until = Math.max(cur.until, hasUntil ? Number(extra.until) : 0);
    if (until) next.until = until;
    try {
      await st.set(key, { ...next, marks: [mark, ...before.marks].slice(0, MARKS_KEPT) }, { ttl: SPENT_TTL });
    } catch {
      // Only the count.
      return next;
    }
    if (attempt + 1 >= ADD_TRIES) break;
    if (settle) await pause(settle * (0.75 + Math.random() * 0.5));
    const after = await loadSpent(st, clock(), key);
    if (!after.answered || after.out.hour !== cur.hour || after.marks.includes(mark) || sameCount(after, before)) break;
    await pause(Math.random() * 15 * (attempt + 1));
  }
  return next;
}

/**
 * Points left this hour for a kind of work. 'screen' may use whatever the
 * site has left; 'scan' and 'background' also keep to their own part.
 * Nothing is left for work that can wait while the product itself said the
 * pool is used up or nearly so (`spent.until`): what remains is for people
 * using the pages.
 */
export function leftFor(kind, spent, shares = SHARES, now = null) {
  const b = sharesFor(spent?.tenantQ, shares);
  const total = KINDS.reduce((sum, k) => sum + whole(spent?.[k]), 0);
  const site = Math.max(0, b.site - total);
  if (kind === 'screen') return site;
  if (now !== null && Number(spent?.until) > now) return 0;
  const own = (kind === 'background' ? b.background : b.scan) - whole(spent?.[kind]);
  return Math.max(0, Math.min(site, own));
}

/**
 * A meter for one run of `kind`, opened from the site's count. `close()`
 * writes what the run spent back to the count; call it in a `finally`.
 * `signal(res)` hands a response's headers to the count (the site's own
 * quota, "nearly used up"), and throws QuotaError when the response is the
 * hourly refusal.
 */
export async function openRun(st, now, kind = 'scan', shares = SHARES, key = SPENT_KEY) {
  const clock = typeof now === 'function' ? now : () => now;
  const spent = await readSpent(st, clock, key);
  const until = nextHour(clock());
  const m = meter({ left: leftFor(kind, spent, shares, clock()), until });
  let tenantQ = null;
  let seenUntil = 0;
  let written = 0;
  m.kind = kind;
  m.signal = (res) => {
    const q = tenantQuotaFrom(res);
    if (q !== null) tenantQ = q;
    const sig = quotaFrom(res, clock());
    if (sig && (sig.left === 0 || sig.left === null || sig.left < POOL_POINTS * 0.1)) seenUntil = Math.max(seenUntil, sig.until);
    if (isQuotaRefusal(res)) throw new QuotaError(sig?.until ?? until, clock());
  };
  /** True once the product said the pool is used up or nearly so: work that can wait should stop. */
  m.low = () => seenUntil > clock();
  m.close = async () => {
    const delta = m.spent - written;
    written = m.spent;
    const extra = {};
    if (tenantQ !== null) extra.tenantQ = tenantQ;
    if (seenUntil) extra.until = seenUntil;
    return addSpent(st, clock, delta, kind, extra, key);
  };
  return m;
}

/** Forge lets a queue event or a retry wait 15 minutes at most. */
export const MAX_WAIT_STEP_S = 900;

/** Seconds to sleep before looking again, in steps Forge allows: the wait is chained until `until` has passed. */
export function waitStep(until, now) {
  return Math.max(30, Math.min(MAX_WAIT_STEP_S, Math.ceil((Number(until) - now) / 1000) + 5));
}

/** True while a saved wait (`{ until, why }`) has not passed. */
export const isWaiting = (wait, now) => Boolean(wait && Number(wait.until) > now);

/** "in about 12 minutes", "in under a minute". */
export function inMinutes(ms) {
  const minutes = Math.ceil(Math.max(0, Number(ms) || 0) / 60_000);
  if (minutes <= 1) return 'in about a minute';
  if (minutes >= 60) return 'in about an hour';
  return `in about ${minutes} minutes`;
}

/**
 * The words for work that is waiting, for the screen.
 *   product  'Jira' or 'Confluence'
 *   wait     { until, why }  why: 'quota' (the product refused) or 'share' (the site's own share)
 *   what     what is waiting, as the screen names it ('The scan', 'This report')
 */
export function waitMessage(product, wait, now, what = 'The scan') {
  const when = inMinutes(Number(wait?.until) - now);
  if (wait?.why === 'share') {
    return `${what} has read as much from ${product} as this app may in one hour on one site. It carries on by itself ${when}; nothing is lost and you can leave this page.`;
  }
  return `${product}'s hourly limit for this app is used up. ${what} carries on by itself ${when}; nothing is lost and you can leave this page.`;
}

/** The words for a screen action that could not read just now. */
export function busyMessage(product, waitMs) {
  return `${product}'s hourly limit for this app is used up. Try again ${inMinutes(waitMs)}.`;
}

/** How long a person is remembered as an administrator. */
export const ADMIN_TTL_S = 120;

/** The storage key for a person's remembered check. The account ID itself is not kept. */
export function adminKey(accountId, scope = '') {
  return `hourly-limit:admin:${createHash('sha256').update(`${scope}|${accountId}`).digest('hex').slice(0, 40)}`;
}

/**
 * True when this person passed the administrator check in the last two
 * minutes. Use it only for calls that read; a call that changes anything in
 * the product or in the app's settings asks the product again.
 */
export async function recallAdmin(st, accountId, now, scope = '') {
  if (!accountId) return false;
  try {
    const saved = await st.get(adminKey(accountId, scope));
    return Boolean(saved && Number(saved.until) > now);
  } catch {
    return false;
  }
}

/** Remembers a check that passed, for ADMIN_TTL_S. */
export async function rememberAdmin(st, accountId, now, scope = '') {
  if (!accountId) return;
  try {
    await st.set(adminKey(accountId, scope), { until: now + ADMIN_TTL_S * 1000 }, { ttl: { value: ADMIN_TTL_S, unit: 'SECONDS' } });
  } catch {
    // Only a saving: the next call asks the product again.
  }
}
