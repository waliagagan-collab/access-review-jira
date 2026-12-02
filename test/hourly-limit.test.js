import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as hl from '../src/lib/hourly-limit.js';

// Copy this file to an app's test/ folder next to its src/lib/hourly-limit.js.

const res = (status, headers = {}) => ({ status, ok: status >= 200 && status < 300, headers: { get: (n) => headers[n] ?? null } });
const HOUR = 3_600_000;
const T0 = 500_000 * HOUR + 10 * 60_000; // ten past a full hour

function memory() {
  const map = new Map();
  return { map, get: async (k) => map.get(k), set: async (k, v) => void map.set(k, structuredClone(v)) };
}

test('the next full hour is the start of the next clock hour, a little after', () => {
  assert.equal(hl.nextHour(T0), 500_001 * HOUR + 20_000);
  assert.equal(hl.nextHour(500_000 * HOUR), 500_001 * HOUR + 20_000);
});

test('a 429 that names the quota is the hourly limit; a burst 429 is not', () => {
  assert.equal(hl.isQuotaRefusal(res(429, { 'RateLimit-Reason': 'jira-quota-global-based', 'Retry-After': '1847' })), true);
  assert.equal(hl.isQuotaRefusal(res(429, { 'RateLimit-Reason': 'jira-quota-tenant-based' })), true);
  assert.equal(hl.isQuotaRefusal(res(429, { 'RateLimit-Reason': 'conf-global-based' })), true);
  assert.equal(hl.isQuotaRefusal(res(429, { 'RateLimit-Reason': 'confluence-quota-global-based' })), true);
  assert.equal(hl.isQuotaRefusal(res(429, { 'RateLimit-Reason': 'jira-burst-based', 'Retry-After': '1' })), false);
  assert.equal(hl.isQuotaRefusal(res(429, { 'RateLimit-Reason': 'jira-per-issue-on-write' })), false);
  assert.equal(hl.isQuotaRefusal(res(200, { 'RateLimit-Reason': 'jira-quota-global-based' })), false);
});

test('a 429 with no reason is the hourly limit only when it asks for a long wait', () => {
  assert.equal(hl.isQuotaRefusal(res(429, { 'Retry-After': '5' })), false);
  assert.equal(hl.isQuotaRefusal(res(429, {})), false);
  assert.equal(hl.isQuotaRefusal(res(429, { 'Retry-After': '1800' })), true);
  assert.equal(hl.isQuotaRefusal(res(429, { RateLimit: '"global-app-quota";r=0;t=50' })), true);
});

test('quotaFrom reads the refusal, what is left, and "near the limit"', () => {
  assert.deepEqual(hl.quotaFrom(res(429, { 'RateLimit-Reason': 'jira-quota-global-based', 'Retry-After': '600' }), T0), { until: T0 + 600_000, left: 0 });
  assert.deepEqual(hl.quotaFrom(res(429, { 'RateLimit-Reason': 'jira-quota-global-based' }), T0), { until: hl.nextHour(T0), left: 0 });
  assert.deepEqual(hl.quotaFrom(res(200, { RateLimit: '"global-app-quota";r=11000;t=600' }), T0), { until: T0 + 600_000, left: 11000 });
  assert.deepEqual(hl.quotaFrom(res(200, { 'X-RateLimit-NearLimit': 'true' }), T0), { until: hl.nextHour(T0), left: null });
  assert.equal(hl.quotaFrom(res(200, { RateLimit: '"global-app-quota";t=200' }), T0), null);
  assert.equal(hl.quotaFrom(res(429, { 'RateLimit-Reason': 'jira-burst-based', 'Retry-After': '1' }), T0), null);
});

test('a wait is never taken as more than an hour', () => {
  assert.equal(hl.retryAfterMs(res(429, { 'Retry-After': '99999' })), 3_600_000);
  assert.equal(hl.retryAfterMs(res(429, {}), 7000), 7000);
  assert.equal(hl.quotaFrom(res(429, { 'RateLimit-Reason': 'jira-quota-global-based', 'Retry-After': '99999' }), T0).until, T0 + 3_600_000);
});

test('a site quota is read from the policy line', () => {
  assert.equal(hl.tenantQuotaFrom(res(200, { 'RateLimit-Policy': '"tenant-app-quota";q=120000;w=3600' })), 120000);
  assert.equal(hl.tenantQuotaFrom(res(200, { 'RateLimit-Policy': '"global-app-quota";q=65000;w=3600' })), 0);
  assert.equal(hl.tenantQuotaFrom(res(200, {})), null);
});

test('costs follow Atlassian\'s examples', () => {
  // GET /rest/api/3/issue/ABC-123 = 2
  assert.equal(hl.costOf('/rest/api/3/issue/ABC-123', 'GET', { id: '1', key: 'ABC-123' }), 2);
  // group members, 8 users = 17
  assert.equal(hl.costOf('/rest/api/3/group/member?groupname=my-group', 'GET', { values: new Array(8).fill({}) }), 17);
  // creating a work item = 1
  assert.equal(hl.costOf('/rest/api/3/issue', 'POST', { id: '2' }), 1);
  // Confluence: one page = 2, one user = 3, a write = 1
  assert.equal(hl.costOf('/wiki/rest/api/content/123456', 'GET', { id: '123456' }), 2);
  assert.equal(hl.costOf('/wiki/rest/api/user?accountId=abc', 'GET', { accountId: 'abc' }), 3);
  assert.equal(hl.costOf('/wiki/rest/api/content/123456', 'PUT', { id: '123456' }), 1);
});

test('a search sent as POST is a read, and counts its work items', () => {
  assert.equal(hl.costOf('/rest/api/3/search/jql', 'POST', { issues: new Array(100).fill({}) }), 101);
  assert.equal(hl.costOf('/rest/api/3/worklog/list', 'POST', new Array(40).fill({})), 41);
  assert.equal(hl.costOf('/rest/api/3/search/approximate-count', 'POST', { count: 1234 }), 1);
});

test('users, groups, roles and permissions cost two each', () => {
  assert.equal(hl.costOf('/rest/api/3/user/bulk?accountId=a', 'GET', { values: new Array(100).fill({}) }), 201);
  assert.equal(hl.costOf('/rest/api/3/users/search', 'GET', new Array(200).fill({})), 401);
  assert.equal(hl.costOf('/rest/api/3/group/bulk', 'GET', { values: new Array(50).fill({}) }), 101);
  assert.equal(hl.costOf('/rest/api/3/mypermissions?permissions=ADMINISTER', 'GET', { permissions: { ADMINISTER: {} } }), 3);
  assert.equal(hl.costOf('/rest/api/3/project/10000/role/10002', 'GET', { id: 10002, actors: [] }), 1);
  assert.equal(hl.costOf('/rest/api/3/project/10000/role/10002', 'GET', { id: 10002, name: 'Admins' }), 3);
  assert.equal(hl.costOf('/wiki/api/v2/spaces/1/permissions', 'GET', { results: new Array(50).fill({}) }), 101);
  assert.equal(hl.costOf('/wiki/rest/api/group/abc/membersByGroupId', 'GET', { results: new Array(200).fill({}) }), 401);
  assert.equal(hl.costOf('/wiki/rest/api/search/user?cql=type=user', 'GET', { results: new Array(200).fill({}) }), 401);
  assert.equal(hl.costOf('/rest/servicedeskapi/servicedesk/1/customer', 'GET', { values: new Array(50).fill({}) }), 101);
  assert.equal(hl.costOf('/rest/servicedeskapi/organization/7/user', 'GET', { values: new Array(50).fill({}) }), 101);
});

test('other lists cost one each, also when the path has a route object', () => {
  assert.equal(hl.costOf({ value: '/wiki/rest/api/content/search?cql=x' }, 'GET', { results: new Array(50).fill({}) }), 51);
  assert.equal(hl.costOf('/rest/api/3/project/search', 'GET', { values: new Array(50).fill({}) }), 51);
  assert.equal(hl.costOf('/rest/api/3/issue/1/worklog', 'GET', { worklogs: new Array(7).fill({}) }), 8);
  assert.equal(hl.costOf('/rest/api/3/field', 'GET', new Array(300).fill({})), 301);
  assert.equal(hl.costOf('/rest/api/3/groups/picker', 'GET', { header: 'x', total: 3, groups: [{}, {}, {}] }), 7);
  assert.equal(hl.costOf('/rest/api/3/search/jql', 'GET', null), 1);
});

test('a meter stops at its limit and names when to carry on', () => {
  const m = hl.meter({ left: 300, until: 12345 });
  m.add(250);
  assert.equal(m.left(), 50);
  assert.equal(m.fits(50), true);
  assert.equal(m.fits(51), false);
  assert.doesNotThrow(() => m.check(() => 100, 50));
  try {
    m.check(() => 100, 101);
    assert.fail('should have thrown');
  } catch (err) {
    assert.equal(err.share, true);
    assert.equal(err.until, 12345);
    assert.equal(hl.mustWait(err), true);
  }
  assert.equal(hl.mustWait(new Error('other')), false);
  assert.equal(hl.mustWait(new hl.QuotaError(T0 + 1000, T0)), true);
});

test('the count is kept per clock hour and starts again when the hour turns', async () => {
  const st = memory();
  await hl.addSpent(st, T0, 500, 'scan');
  await hl.addSpent(st, T0 + 1000, 200, 'background');
  await hl.addSpent(st, T0 + 2000, 30, 'screen');
  let spent = await hl.readSpent(st, T0 + 3000);
  assert.deepEqual([spent.scan, spent.background, spent.screen], [500, 200, 30]);
  spent = await hl.readSpent(st, T0 + HOUR);
  assert.deepEqual([spent.scan, spent.background, spent.screen], [0, 0, 0]);
});

test('each kind of work keeps to its part, and the site to its ceiling', () => {
  const shares = { site: 24_000, scan: 20_000, background: 6_000 };
  assert.equal(hl.leftFor('scan', { scan: 0, background: 0, screen: 0 }, shares), 20_000);
  assert.equal(hl.leftFor('background', { scan: 0, background: 0, screen: 0 }, shares), 6_000);
  assert.equal(hl.leftFor('screen', { scan: 0, background: 0, screen: 0 }, shares), 24_000);
  assert.equal(hl.leftFor('scan', { scan: 19_000, background: 4_500, screen: 0 }, shares), 500);
  assert.equal(hl.leftFor('background', { scan: 20_000, background: 1_000, screen: 2_000 }, shares), 1_000);
  assert.equal(hl.leftFor('screen', { scan: 20_000, background: 4_000, screen: 500 }, shares), 0);
});

test('work that can wait gets nothing while the product says the pool is used up', () => {
  const spent = { scan: 100, background: 0, screen: 0, until: T0 + 60_000 };
  assert.equal(hl.leftFor('scan', spent, hl.SHARES, T0), 0);
  assert.equal(hl.leftFor('background', spent, hl.SHARES, T0), 0);
  assert.equal(hl.leftFor('screen', spent, hl.SHARES, T0), hl.SHARES.site - 100);
  assert.equal(hl.leftFor('scan', spent, hl.SHARES, T0 + 61_000), hl.SHARES.scan - 100);
});

test('a site with its own quota gets shares of that quota', () => {
  assert.deepEqual(hl.sharesFor(120_000), { site: 96_000, scan: 84_000, background: 36_000, tenant: true });
  assert.deepEqual(hl.sharesFor(900_000).site, 400_000);
  assert.equal(hl.sharesFor(0).tenant, false);
  assert.equal(hl.sharesFor(65_000).tenant, false);
});

test('a run opens from the count, writes back what it spent, and can be closed twice', async () => {
  const st = memory();
  await hl.addSpent(st, T0, 19_000, 'scan');
  const run = await hl.openRun(st, () => T0 + 5000, 'scan');
  assert.equal(run.left(), 1000);
  run.add(400);
  await run.close();
  run.add(100);
  await run.close();
  await run.close();
  const spent = await hl.readSpent(st, T0 + 6000);
  assert.equal(spent.scan, 19_500);
  assert.throws(() => run.check(() => T0 + 6000, 600), (err) => err.share === true && err.until === hl.nextHour(T0 + 5000));
});

test('a run passes the product\'s signals on: refusal, nearly used up, site quota', async () => {
  const st = memory();
  const run = await hl.openRun(st, () => T0, 'background');
  run.signal(res(200, { 'RateLimit-Policy': '"tenant-app-quota";q=120000;w=3600' }));
  assert.equal(run.low(), false);
  run.signal(res(200, { RateLimit: '"global-app-quota";r=3000;t=900' }));
  assert.equal(run.low(), true);
  assert.throws(
    () => run.signal(res(429, { 'RateLimit-Reason': 'jira-quota-global-based', 'Retry-After': '900' })),
    (err) => err.quota === true && err.until === T0 + 900_000 && err.retryAfter === 900,
  );
  run.add(10);
  await run.close();
  const spent = await hl.readSpent(st, T0 + 1000);
  assert.equal(spent.tenantQ, 120000);
  assert.equal(spent.until, T0 + 900_000);
  assert.equal(spent.background, 10);
  assert.equal(hl.leftFor('background', spent, hl.SHARES, T0 + 1000), 0);
});

test('a burst 429 does not stop a run', async () => {
  const run = await hl.openRun(memory(), () => T0, 'scan');
  assert.doesNotThrow(() => run.signal(res(429, { 'RateLimit-Reason': 'jira-burst-based', 'Retry-After': '2' })));
  assert.equal(run.low(), false);
});

test('storage that does not answer never stops the work', async () => {
  const broken = { get: async () => { throw new Error('down'); }, set: async () => { throw new Error('down'); } };
  const spent = await hl.readSpent(broken, T0);
  assert.equal(spent.scan, 0);
  await assert.doesNotReject(hl.addSpent(broken, T0, 10, 'scan'));
  const run = await hl.openRun(broken, () => T0, 'scan');
  assert.equal(run.left(), hl.SHARES.scan);
  await assert.doesNotReject(run.close());
});

test('a wait is slept in steps Forge allows', () => {
  assert.equal(hl.waitStep(T0 + 40 * 60_000, T0), 900);
  assert.equal(hl.waitStep(T0 + 60_000, T0), 65);
  assert.equal(hl.waitStep(T0 - 5000, T0), 30);
  assert.equal(hl.isWaiting({ until: T0 + 1 }, T0), true);
  assert.equal(hl.isWaiting({ until: T0 }, T0), false);
  assert.equal(hl.isWaiting(null, T0), false);
});

test('the words for the screen say why and when', () => {
  assert.equal(hl.inMinutes(30_000), 'in about a minute');
  assert.equal(hl.inMinutes(12 * 60_000), 'in about 12 minutes');
  assert.equal(hl.inMinutes(3 * HOUR), 'in about an hour');
  const quota = hl.waitMessage('Jira', { until: T0 + 20 * 60_000, why: 'quota' }, T0, 'The scan');
  assert.match(quota, /^Jira's hourly limit for this app is used up\. The scan carries on by itself in about 20 minutes/);
  const share = hl.waitMessage('Confluence', { until: T0 + 5 * 60_000, why: 'share' }, T0, 'The snapshot');
  assert.match(share, /^The snapshot has read as much from Confluence as this app may in one hour on one site\. It carries on by itself in about 5 minutes/);
  assert.equal(hl.busyMessage('Jira', 9 * 60_000), "Jira's hourly limit for this app is used up. Try again in about 9 minutes.");
});

test('an administrator is remembered for two minutes, without keeping the account ID', async () => {
  const st = memory();
  assert.equal(await hl.recallAdmin(st, 'acc-1', T0), false);
  await hl.rememberAdmin(st, 'acc-1', T0);
  assert.equal(await hl.recallAdmin(st, 'acc-1', T0 + 119_000), true);
  assert.equal(await hl.recallAdmin(st, 'acc-1', T0 + 121_000), false);
  assert.equal(await hl.recallAdmin(st, 'acc-2', T0 + 1000), false);
  assert.equal(await hl.recallAdmin(st, 'acc-1', T0 + 1000, 'project:10000'), false);
  assert.equal(await hl.recallAdmin(st, '', T0), false);
  for (const key of st.map.keys()) assert.equal(key.includes('acc-1'), false);
});
