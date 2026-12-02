import api, { route } from '@forge/api';
import { openRun, spend, retryAfterMs, busyMessage, recallAdmin, rememberAdmin } from './hourly-limit.js';
import { limitStore } from './store.js';

/**
 * Server-side authorization for every resolver.
 *
 * The admin page is only rendered for Jira administrators, but a resolver
 * can be invoked directly, so where the module appears is not an
 * authorization control. Every resolver asks Jira, as the calling user,
 * whether that user holds the global ADMINISTER permission, and refuses
 * otherwise. Any failure to confirm (network, 5xx, odd response) refuses too.
 *
 * Two things about Jira's hourly limit (lib/hourly-limit.js). A 429 on the
 * check is not an answer about the person: it comes back as `busy`, never as
 * "not an administrator". And a check that passed is remembered for two
 * minutes, for resolvers that only read (`readOnly`): the status poll, the
 * settings and opening a review. A resolver that changes anything asks Jira
 * every time.
 */

export const NOT_ADMIN_MESSAGE =
  'Only Jira administrators can use Access Review. Ask a Jira admin to open it.';
export const CHECK_FAILED_MESSAGE =
  'Could not confirm that you are a Jira administrator. Refresh the page and try again.';
/** A short "slow down" from Jira on the check. */
export const JIRA_BUSY_MESSAGE = 'Jira asked the app to slow down. Try again in a minute.';

const MY_PERMISSIONS = route`/rest/api/3/mypermissions?permissions=ADMINISTER`;

/** Pure: a /mypermissions?permissions=ADMINISTER body -> is this a Jira admin? */
export const isJiraAdmin = (body) => body?.permissions?.ADMINISTER?.havePermission === true;

/**
 * Asks Jira as the calling user. Never throws. The check is counted as a
 * screen read of this site (hourly-limit:spent).
 */
export async function checkAdmin(request, { readOnly = false, st = limitStore, now = Date.now } = {}) {
  const accountId = request?.context?.accountId ?? null;
  if (readOnly && (await recallAdmin(st, accountId, now()))) return { allowed: true, remembered: true };
  const run = await openRun(st, now, 'screen');
  try {
    const res = await api.asUser().requestJira(MY_PERMISSIONS, { headers: { Accept: 'application/json' } });
    if (!res.ok) spend(run, MY_PERMISSIONS, 'GET', null);
    if (res.status === 429) {
      try {
        run.signal(res);
      } catch (err) {
        if (err?.quota) return { allowed: false, reason: 'busy', quota: true, waitMs: err.waitMs };
        throw err;
      }
      return { allowed: false, reason: 'busy', quota: false, waitMs: retryAfterMs(res) };
    }
    run.signal(res);
    if (res.status === 401 || res.status === 403) return { allowed: false, reason: 'not-admin' };
    if (!res.ok) return { allowed: false, reason: 'check-failed' };
    const body = await res.json();
    spend(run, MY_PERMISSIONS, 'GET', body);
    if (!isJiraAdmin(body)) return { allowed: false, reason: 'not-admin' };
    await rememberAdmin(st, accountId, now());
    return { allowed: true };
  } catch {
    return { allowed: false, reason: 'check-failed' };
  } finally {
    await run.close();
  }
}

/**
 * Pure: the response a refused resolver returns. `busy` (Jira answered the
 * check with 429) is `limited`, with the hourly-limit words when that is the
 * reason: the page shows the text and stays as it is.
 */
export const refusal = (reason, gate = {}) =>
  reason === 'busy'
    ? { ok: false, limited: true, error: gate.quota ? busyMessage('Jira', gate.waitMs) : JIRA_BUSY_MESSAGE }
    : { ok: false, forbidden: true, error: reason === 'not-admin' ? NOT_ADMIN_MESSAGE : CHECK_FAILED_MESSAGE };

/**
 * Wraps a resolver so it runs only for a confirmed administrator.
 * `readOnly`: the resolver only reads, so a check that passed in the last
 * two minutes is enough.
 */
export const adminOnly =
  (fn, check = checkAdmin, { readOnly = false } = {}) =>
  async (request) => {
    const gate = await check(request, { readOnly });
    return gate?.allowed === true ? fn(request) : refusal(gate?.reason, gate ?? {});
  };
