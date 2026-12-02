import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import ForgeReconciler, {
  Box,
  Button,
  DynamicTable,
  Frame,
  Heading,
  Inline,
  Label,
  Link,
  Lozenge,
  Modal,
  ModalBody,
  ModalFooter,
  ModalHeader,
  ModalTitle,
  ModalTransition,
  ProgressBar,
  SectionMessage,
  Select,
  Spinner,
  Stack,
  Strong,
  Tab,
  TabList,
  TabPanel,
  Tabs,
  Text,
  Textfield,
} from '@forge/react';
import { invoke, view, events } from '@forge/bridge';
import { licenseGate, licenseMessage } from '../lib/scan.js';
import { scanProgress, showReviewPrompt, utcDay, utcStamp, OPEN_REVIEW_EVENT, FRAME_READY_EVENT } from '../lib/ui.js';
import { DECISIONS, DECISION_WORDS, MAX_NOTE, decisionStats, filterReviewRows, quarterName, isActiveNonAdmin, isClosedAccount } from '../lib/review.js';

const REVIEW_URL = 'https://marketplace.atlassian.com/apps/285025617?tab=reviews';

const PERIODS = [30, 60, 90, 180, 365].map((d) => ({
  label: `Activity in the last ${d} days`,
  value: String(d),
}));

// Dates and times are UTC, from the same helpers the evidence file uses.
const fmtDate = (iso) => utcDay(iso) || '—';
const fmtTime = (iso) => utcStamp(iso) || '—';
const totalsText = (s) => (s ? `${s.keep ?? 0} keep, ${s.remove ?? 0} remove, ${s.flag ?? 0} follow up, ${s.undecided ?? 0} undecided` : 'totals not recorded');
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

// The status is read every 15 seconds while a snapshot runs. The call reads
// storage only; Jira is asked whether you are an administrator at most every
// two minutes (3 points), so a page left open costs little.
const POLL_MS = 15_000;

/** A refused call as an error. `limited`: Jira's hourly limit or a short "slow down"; its words are shown as they are. */
const refused = (res) => Object.assign(new Error(res?.error ?? 'refused'), { limited: Boolean(res?.limited) });
/** The words for a failed action: the server's words when Jira asked to wait, otherwise what failed and why. */
const failText = (what, err) => (err?.limited ? err.message : `${what}: ${err?.message ?? 'no response'}.`);

const phaseText = (s) => {
  switch (s?.phase) {
    case 'roles':
      return 'Reading which groups grant which Jira product';
    case 'groups':
      return `Listing groups — ${s.groupCount ?? 0} so far`;
    case 'members':
      return `Listing group members — ${s.usersFound ?? 0} memberships read`;
    case 'issues':
      return `Scanning recent activity — ${s.issuesScanned ?? 0} issues`;
    case 'verify':
      return `Checking users — ${s.verified ?? 0} checked, ${s.inactiveFound ?? 0} with no activity so far`;
    case 'finalize':
      return 'Building the review';
    default:
      return 'Working';
  }
};

/**
 * One-time request for a Marketplace review, shown only after a review has
 * been signed off. Closing it hides it for the whole site.
 */
function ReviewPrompt({ onHide }) {
  return (
    <SectionMessage appearance="discovery" title="Did this make your access review easier?">
      <Stack space="space.100">
        <Text>
          A short review on the Atlassian Marketplace helps other admins find this app. It takes a minute, and we
          read every one.
        </Text>
        <Inline space="space.100" alignBlock="center">
          <Link href={REVIEW_URL} openNewTab>
            Write a review
          </Link>
          <Button appearance="subtle" onClick={onHide}>
            No thanks
          </Button>
        </Inline>
      </Stack>
    </SectionMessage>
  );
}

const HowItWorks = ({ compact, onToggle }) =>
  compact ? (
    <SectionMessage>
      <Inline space="space.100" alignBlock="center" shouldWrap>
        <Text>
          A snapshot of every user, their groups, Jira products, admin groups and recent activity. Mark each person Keep,
          Remove or Follow up, sign the review off, and download the evidence. Read-only: nothing on your site changes.
        </Text>
        <Button appearance="subtle" spacing="compact" onClick={onToggle}>
          How it works
        </Button>
      </Inline>
    </SectionMessage>
  ) : (
    <SectionMessage title="How it works">
      <Stack space="space.100">
        <Text>
          <Strong>Start a review</Strong> and the app takes a snapshot of the site: every group (including empty ones),
          who is in it, which Jira product each group grants, who is in an admin group, and whether each person did
          anything in Jira in the window: created an issue, changed a status or field, commented or logged work. A
          person is shown as inactive only after a search of all issues the app can see finds nothing they did in the
          window. Admin groups are recognised by name. Products other than Jira are not read, so a group that only
          grants Confluence shows no product.
        </Text>
        <Text>
          Then review: mark each person <Strong>Keep</Strong>, <Strong>Remove</Strong> or <Strong>Follow up</Strong>,
          add notes, and <Strong>Complete review</Strong> to sign it off with your name and the time. Download the
          evidence as Excel (summary, users, groups and changes) for your SOC 2 or ISO 27001 file. The next review
          counts who was added, who left and who joined an admin group since this one, and its evidence file names
          them.
        </Text>
        <Text>
          The app never changes anything. To act on the Remove list, use Atlassian Administration. For inactive users
          who are not admins, Seat Reclaim for Jira frees their seats after you confirm, with an undo.
        </Text>
        {onToggle && (
          <Box>
            <Button appearance="subtle" spacing="compact" onClick={onToggle}>
              Hide
            </Button>
          </Box>
        )}
      </Stack>
    </SectionMessage>
  );

// ---------------------------------------------------------------------------
// Review tab
// ---------------------------------------------------------------------------

const ALL = { label: 'Everyone', value: '' };
const VIEWS = [
  ALL,
  { label: 'In admin groups', value: 'admins' },
  { label: 'Active in the window', value: 'active' },
  { label: 'No activity in the window', value: 'inactive' },
  { label: 'Activity not checked', value: 'unchecked' },
  { label: 'New since previous review', value: 'new' },
];
const DECISION_FILTERS = [
  { label: 'Any decision', value: '' },
  { label: 'Undecided', value: 'undecided' },
  { label: 'Keep', value: 'keep' },
  { label: 'Remove', value: 'remove' },
  { label: 'Follow up', value: 'flag' },
];
const ALL_PRODUCTS = { label: 'All Jira products', value: '' };
const ALL_GROUPS = { label: 'All groups', value: '' };

const decisionAppearance = { keep: 'primary', remove: 'danger', flag: 'warning' };
const decisionLozenge = { keep: 'success', remove: 'removed', flag: 'moved' };

function StartReview({ gate, running, stale, busy, onStart, period, setPeriod, hasReviews }) {
  return (
    <Inline space="space.100" alignBlock="end" shouldWrap>
      <Box xcss={{ minWidth: '250px' }}>
        <Label labelFor="period">Activity window</Label>
        <Select id="period" options={PERIODS} value={period} onChange={setPeriod} isDisabled={(running && !stale) || !gate.allowed} />
      </Box>
      <Button appearance={hasReviews ? 'default' : 'primary'} onClick={onStart} isDisabled={(running && !stale) || busy || !gate.allowed}>
        {running && !stale ? 'Taking snapshot…' : stale ? 'Restart snapshot' : hasReviews ? 'Start a new review' : 'Start a review'}
      </Button>
    </Inline>
  );
}

function ReviewPanel({ gate, status, refresh, review, rows, setRows, reload, loading, loadError }) {
  const [period, setPeriod] = useState(PERIODS[2]);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState(null);
  const [showHow, setShowHow] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [removeAsk, setRemoveAsk] = useState(null);
  const [noteFor, setNoteFor] = useState(null);
  const [noteText, setNoteText] = useState('');
  const [query, setQuery] = useState('');
  const [searchVersion, setSearchVersion] = useState(0);
  const [productFilter, setProductFilter] = useState(ALL_PRODUCTS);
  const [groupFilter, setGroupFilter] = useState(ALL_GROUPS);
  const [viewFilter, setViewFilter] = useState(ALL);
  const [decisionFilter, setDecisionFilter] = useState(DECISION_FILTERS[0]);
  const [justCompleted, setJustCompleted] = useState(false);
  // Decisions are sent one at a time, in the order they were clicked, so two
  // saves never race each other on the server.
  const sending = useRef(Promise.resolve());
  const [pending, setPending] = useState(0);

  const [reviewHidden, setReviewHidden] = useState(true);
  const hideReview = () => {
    setReviewHidden(true);
    invoke('hideReviewPrompt').catch(() => {});
  };
  useEffect(() => {
    invoke('getSettings')
      .then((res) => {
        if (res?.ok) setReviewHidden(Boolean(res.settings?.reviewPromptHiddenAt));
      })
      .catch(() => {});
  }, []);

  const state = status?.state;
  const running = state?.status === 'running';
  const stale = Boolean(status?.stale);
  const scan = scanProgress(state);

  // Poll only while a snapshot is actually being built.
  useEffect(() => {
    if (!running) return undefined;
    const id = setInterval(refresh, POLL_MS);
    return () => clearInterval(id);
  }, [running, refresh]);

  // `remove` is the list of reviews the admin agreed may go to make room.
  const start = async (remove) => {
    setRemoveAsk(null);
    setBusy(true);
    setMessage(null);
    try {
      const res = await invoke('startReview', { days: Number(period.value), ...(Array.isArray(remove) ? { remove } : {}) });
      if (res?.confirmRemove) setRemoveAsk(res.confirmRemove);
      else if (!res?.ok) setMessage(res?.error ?? 'Could not start the review.');
      await refresh();
    } catch (err) {
      setMessage(
        `Could not start the review: ${err?.message ?? 'the app did not respond'}. Try again, and if it keeps happening email support@telcomaglobal.com.`
      );
    } finally {
      setBusy(false);
    }
  };

  const cancel = async () => {
    setBusy(true);
    setMessage(null);
    try {
      const res = await invoke('cancelScan');
      if (!res?.ok) throw refused(res);
      await refresh();
    } catch (err) {
      setMessage(failText('Could not cancel the snapshot', err));
    } finally {
      setBusy(false);
    }
  };

  const locked = review?.status === 'complete';

  // Decisions are applied on the page first and sent after, so a slow network
  // never makes a click feel ignored. A refused change is put back. Clearing
  // a decision clears its note too, as the server does.
  const decide = (row, decision, note = decision ? (row.note ?? '') : '') => {
    const previous = { decision: row.decision, note: row.note };
    const reviewId = review.id;
    setRows((prev) => prev.map((r) => (r.accountId === row.accountId ? { ...r, decision, note } : r)));
    setPending((n) => n + 1);
    const send = async () => {
      try {
        const res = await invoke('setDecision', { reviewId, accountId: row.accountId, decision, note });
        if (!res?.ok) throw refused(res);
        setRows((prev) =>
          prev.map((r) =>
            r.accountId === row.accountId
              ? { ...r, decision: res.decision ?? decision, note: res.note ?? note, decidedAt: res.at ?? null, decidedByName: decision ? 'you' : null }
              : r
          )
        );
      } catch (err) {
        setRows((prev) => prev.map((r) => (r.accountId === row.accountId ? { ...r, ...previous } : r)));
        setMessage(failText('Could not save that decision', err));
      } finally {
        setPending((n) => n - 1);
      }
    };
    sending.current = sending.current.then(send, send);
    return sending.current;
  };

  const keepAllActive = async () => {
    setBusy(true);
    try {
      await sending.current;
      // The server picks the rows from the stored review, so the request stays small on any site.
      const res = await invoke('setDecisionsBulk', { reviewId: review.id, decision: 'keep' });
      if (!res?.ok) throw refused(res);
      // The same people with new decisions: the names on the page are kept.
      await reload({ keepNames: true });
    } catch (err) {
      setMessage(failText('Could not mark them', err));
    } finally {
      setBusy(false);
    }
  };

  const complete = async () => {
    setConfirmOpen(false);
    setBusy(true);
    try {
      // Every click has been saved before the count is taken.
      await sending.current;
      const res = await invoke('completeReview', { reviewId: review.id, expectedUndecided: liveStats.undecided });
      if (res?.changed) {
        // Storage does not hold what this page shows. Nothing was signed; show what is stored.
        setMessage(res.error);
        await reload({ keepNames: true });
        return;
      }
      if (!res?.ok) throw refused(res);
      setJustCompleted(true);
      await refresh();
      await reload({ keepNames: true });
    } catch (err) {
      setMessage(failText('Could not sign off', err));
    } finally {
      setBusy(false);
    }
  };

  const reopen = async () => {
    setBusy(true);
    try {
      const res = await invoke('reopenReview', { reviewId: review.id });
      if (!res?.ok) throw refused(res);
      setJustCompleted(false);
      await refresh();
      await reload({ keepNames: true });
    } catch (err) {
      setMessage(failText('Could not reopen', err));
    } finally {
      setBusy(false);
    }
  };

  const products = review?.products ?? [];
  const productOptions = useMemo(
    () => [ALL_PRODUCTS, ...products.map((p) => ({ label: p.name, value: p.name })), { label: 'No Jira product access', value: 'none' }],
    [products]
  );
  const groupOptions = useMemo(
    () => [ALL_GROUPS, ...(review?.groups ?? []).filter((g) => g.licensedMembers > 0).map((g) => ({ label: g.name, value: g.id }))],
    [review]
  );
  const visible = useMemo(
    () =>
      filterReviewRows(rows, {
        query,
        product: productFilter.value || null,
        group: groupFilter.value || null,
        adminOnly: viewFilter.value === 'admins',
        activity: ['active', 'inactive', 'unchecked'].includes(viewFilter.value) ? viewFilter.value : null,
        decision: decisionFilter.value || null,
        newOnly: viewFilter.value === 'new',
      }),
    [rows, query, productFilter, groupFilter, viewFilter, decisionFilter]
  );
  const filtering = Boolean(query || productFilter.value || groupFilter.value || viewFilter.value || decisionFilter.value);
  const liveStats = useMemo(() => decisionStats(rows, Object.fromEntries(rows.map((r) => [r.accountId, { decision: r.decision }]))), [rows]);
  const decided = liveStats.total - liveStats.undecided;
  const activeUndecided = rows.filter((r) => isActiveNonAdmin(r) && !r.decision).length;
  const changes = review?.changes;
  const hasReviews = (status?.reviews ?? []).length > 0;

  const openNote = (row) => {
    setNoteFor(row);
    setNoteText(row.note ?? '');
  };

  // Tell the evidence frame which review is open: now, and again when the
  // frame says it has loaded (it loads after the page). If the events do not
  // arrive, the frame keeps its default, the newest review.
  const openId = review?.id ?? null;
  const openStatus = review?.status ?? null;
  useEffect(() => {
    if (!openId) return undefined;
    const tell = () => {
      try {
        Promise.resolve(events.emit(OPEN_REVIEW_EVENT, { id: openId })).catch(() => {});
      } catch {
        // no events in this host
      }
    };
    let subscription = null;
    let gone = false;
    tell();
    try {
      Promise.resolve(events.on(FRAME_READY_EVENT, tell))
        .then((sub) => {
          if (gone) sub?.unsubscribe?.();
          else subscription = sub;
        })
        .catch(() => {});
    } catch {
      // no events in this host
    }
    return () => {
      gone = true;
      subscription?.unsubscribe?.();
    };
  }, [openId, openStatus]);

  return (
    <Stack space="space.200">
      <HowItWorks compact={Boolean(review) && !showHow} onToggle={review ? () => setShowHow((v) => !v) : null} />

      <StartReview gate={gate} running={running} stale={stale} busy={busy} onStart={() => start()} period={period} setPeriod={setPeriod} hasReviews={hasReviews} />

      {message && (
        <SectionMessage appearance="warning">
          <Text>{message}</Text>
        </SectionMessage>
      )}
      {loadError && (
        <SectionMessage appearance="warning">
          <Text>{loadError}</Text>
        </SectionMessage>
      )}

      {running && !stale && (
        <Stack space="space.075">
          <ProgressBar ariaLabel="Snapshot progress" value={scan.value} isIndeterminate={scan.indeterminate} />
          <Inline space="space.100" alignBlock="center" shouldWrap>
            <Text>
              {state.paused
                ? `${phaseText(state)}. The snapshot is paused. It continues while this page is open.`
                : status?.waiting
                  ? `${phaseText(state)}. ${status.waiting}`
                  : `${phaseText(state)}. You can leave this page — the snapshot continues.`}
            </Text>
            <Button appearance="subtle" spacing="compact" onClick={cancel} isDisabled={busy}>
              Cancel snapshot
            </Button>
          </Inline>
        </Stack>
      )}

      {stale && (
        <SectionMessage appearance="warning" title="This snapshot appears to be stuck">
          <Text>It has not made progress for over 20 minutes. Restarting is safe — a snapshot changes nothing.</Text>
        </SectionMessage>
      )}

      {state?.status === 'failed' && (
        <SectionMessage appearance="error" title="Snapshot failed">
          <Text>{state.error}</Text>
        </SectionMessage>
      )}

      {justCompleted && review?.status === 'complete' && showReviewPrompt({ earned: true, hidden: reviewHidden }) && (
        <ReviewPrompt onHide={hideReview} />
      )}

      {loading && !review && <Spinner />}

      {review && (
        <Stack space="space.150">
          <Stack space="space.050">
            <Inline space="space.100" alignBlock="center">
              <Heading as="h2" size="medium">
                Access review · {quarterName(review.startedAt)}
              </Heading>
              <Lozenge appearance={locked ? 'success' : 'inprogress'}>{locked ? 'Signed off' : 'Open'}</Lozenge>
            </Inline>
            <Text>
              Snapshot {fmtTime(review.generatedAt)}
              {review.startedByName ? ` by ${review.startedByName}` : ''} · {plural(review.counts?.users ?? 0, 'user', 'users')} ·{' '}
              {review.counts?.admins ?? 0} in admin groups · {review.counts?.inactive ?? 0} with no activity in{' '}
              {review.days} days{review.counts?.unchecked ? ` · ${review.counts.unchecked} not checked` : ''} ·{' '}
              {review.counts?.noAccess ?? 0} with no Jira product access
            </Text>
            {locked && (
              <Text>
                Signed off {fmtTime(review.completedAt)}
                {review.completedByName ? ` by ${review.completedByName}` : ''}: {review.stats?.keep ?? 0} keep,{' '}
                {review.stats?.remove ?? 0} remove, {review.stats?.flag ?? 0} follow up, {review.stats?.undecided ?? 0} undecided.
              </Text>
            )}
            {(review.signoffs ?? []).map((s) => (
              <Text key={`${s.completedAt}-${s.reopenedAt}`} size="small">
                Earlier sign-off: {fmtTime(s.completedAt)}
                {s.completedByName ? ` by ${s.completedByName}` : ''} ({totalsText(s.stats)}). Reopened {fmtTime(s.reopenedAt)}
                {s.reopenedByName ? ` by ${s.reopenedByName}` : ''}.
              </Text>
            ))}
          </Stack>

          {!locked && (
            <Stack space="space.075">
              <ProgressBar ariaLabel="Review progress" value={liveStats.total ? decided / liveStats.total : 0} />
              <Text>
                {decided} of {liveStats.total} decided · {liveStats.keep} keep · {liveStats.remove} remove · {liveStats.flag} follow up
                {liveStats.undecided ? ` · ${liveStats.undecided} undecided` : ''}
                {pending ? ` · saving ${pending}…` : ''}
              </Text>
            </Stack>
          )}

          {changes && (
            <SectionMessage appearance="information" title={`Since the review signed off on ${fmtDate(review.previousCompletedAt)}`}>
              <Text>
                {plural(changes.counts.added, 'user', 'users')} added · {changes.counts.removed} gone ·{' '}
                {changes.counts.becameAdmin} joined an admin group · {changes.counts.gainedProducts} gained a Jira product.
                {changes.counts.added || changes.counts.removed || changes.counts.becameAdmin || changes.counts.gainedProducts
                  ? ' The Changes sheet of the Excel file names them.'
                  : ''}
                {changes.counts.added ? ' To see the added users here, filter the list by "New since previous review".' : ''}
              </Text>
            </SectionMessage>
          )}

          {(review.warnings ?? []).map((w) => (
            <SectionMessage key={w} appearance="warning">
              <Text>{w}</Text>
            </SectionMessage>
          ))}

          <Inline space="space.100" alignBlock="center" shouldWrap>
            {locked ? (
              <Button onClick={reopen} isDisabled={busy || !gate.allowed}>
                Reopen review
              </Button>
            ) : (
              <>
                <Button appearance="primary" onClick={() => setConfirmOpen(true)} isDisabled={busy || loading || !gate.allowed || !rows.length}>
                  Complete review
                </Button>
                <Button onClick={keepAllActive} isDisabled={busy || loading || !activeUndecided || !gate.allowed}>
                  Keep all active non-admins ({activeUndecided})
                </Button>
              </>
            )}
          </Inline>

          <Inline space="space.100" alignBlock="end" shouldWrap>
            <Box xcss={{ minWidth: '200px' }}>
              <Label labelFor="search">Search</Label>
              <Textfield
                key={`search-${searchVersion}`}
                id="search"
                name="search"
                defaultValue={query}
                placeholder="Name or email"
                onChange={(e) => setQuery(e?.target?.value ?? '')}
              />
            </Box>
            <Box xcss={{ minWidth: '180px' }}>
              <Label labelFor="product-filter">Jira product</Label>
              <Select id="product-filter" options={productOptions} value={productFilter} onChange={(v) => setProductFilter(v ?? ALL_PRODUCTS)} />
            </Box>
            <Box xcss={{ minWidth: '200px' }}>
              <Label labelFor="group-filter">Group</Label>
              <Select id="group-filter" options={groupOptions} value={groupFilter} onChange={(v) => setGroupFilter(v ?? ALL_GROUPS)} />
            </Box>
            <Box xcss={{ minWidth: '200px' }}>
              <Label labelFor="view-filter">Show</Label>
              <Select id="view-filter" options={VIEWS} value={viewFilter} onChange={(v) => setViewFilter(v ?? ALL)} />
            </Box>
            <Box xcss={{ minWidth: '160px' }}>
              <Label labelFor="decision-filter">Decision</Label>
              <Select id="decision-filter" options={DECISION_FILTERS} value={decisionFilter} onChange={(v) => setDecisionFilter(v ?? DECISION_FILTERS[0])} />
            </Box>
            {filtering && (
              <Button
                appearance="subtle"
                onClick={() => {
                  setQuery('');
                  setSearchVersion((v) => v + 1);
                  setProductFilter(ALL_PRODUCTS);
                  setGroupFilter(ALL_GROUPS);
                  setViewFilter(ALL);
                  setDecisionFilter(DECISION_FILTERS[0]);
                }}
              >
                Clear filters
              </Button>
            )}
          </Inline>

          <Text>
            Showing {visible.length} of {rows.length}
            {loading && review.rowCount > rows.length ? ` · loading the rest, ${review.rowCount} in all` : ''}
          </Text>

          <DynamicTable
            head={{
              cells: [
                { key: 'name', content: 'User', isSortable: true },
                { key: 'products', content: 'Jira products', isSortable: true },
                { key: 'groups', content: 'Groups' },
                { key: 'activity', content: 'Activity', isSortable: true },
                { key: 'decision', content: 'Decision', isSortable: true },
              ],
            }}
            rows={visible.map((r) => ({
              key: r.accountId,
              cells: [
                {
                  key: `name-${String(r.displayName).toLowerCase()}`,
                  content: (
                    <Stack space="space.025">
                      <Inline space="space.050" alignBlock="center" shouldWrap>
                        <Text>{r.displayName}</Text>
                        {r.admin && <Lozenge appearance="new">Admin group</Lozenge>}
                        {r.newSinceLast && <Lozenge>New</Lozenge>}
                        {r.becameAdmin && <Lozenge appearance="moved">New admin</Lozenge>}
                      </Inline>
                      {r.email && <Text size="small">{r.email}</Text>}
                      {isClosedAccount(r.accountId) && (
                        <Text size="small">Atlassian account closed. Its account ID and any note were erased.</Text>
                      )}
                    </Stack>
                  ),
                },
                {
                  key: `products-${(r.products ?? []).join(',') || '~'}`,
                  content: (r.products ?? []).length ? (r.products ?? []).join(', ') : <Lozenge appearance="default">No Jira product access</Lozenge>,
                },
                {
                  key: `groups-${(r.groupNames ?? []).length}`,
                  content: (
                    <Text size="small">
                      {(r.groupNames ?? []).slice(0, 4).join(', ')}
                      {(r.groupNames ?? []).length > 4 ? ` +${r.groupNames.length - 4} more` : ''}
                      {!(r.groupNames ?? []).length ? '—' : ''}
                    </Text>
                  ),
                },
                {
                  key: `activity-${r.active ? 'a' : r.unchecked ? 'n' : `i${r.severity ?? 0}`}`,
                  content: r.unchecked ? (
                    <Lozenge appearance="default">Not checked</Lozenge>
                  ) : r.active ? (
                    <Stack space="space.025">
                      <Lozenge appearance="success">Active</Lozenge>
                      {r.lastActivityAt && <Text size="small">last seen {fmtDate(r.lastActivityAt)}</Text>}
                    </Stack>
                  ) : (
                    <Lozenge appearance={String(r.bucket).startsWith('over-') ? 'removed' : 'moved'}>{r.label ?? 'No activity'}</Lozenge>
                  ),
                },
                {
                  key: `decision-${r.decision ?? 'z'}`,
                  content: locked ? (
                    <Stack space="space.025">
                      <Lozenge appearance={r.decision ? decisionLozenge[r.decision] : 'default'}>{r.decision ? DECISION_WORDS[r.decision] : 'Undecided'}</Lozenge>
                      {r.note && <Text size="small">{r.note}</Text>}
                    </Stack>
                  ) : (
                    <Stack space="space.050">
                      <Inline space="space.050" shouldWrap>
                        {DECISIONS.map((d) => (
                          <Button
                            key={d}
                            spacing="compact"
                            appearance={r.decision === d ? decisionAppearance[d] : 'default'}
                            onClick={() => decide(r, r.decision === d ? null : d)}
                            isDisabled={!gate.allowed}
                          >
                            {DECISION_WORDS[d]}
                          </Button>
                        ))}
                        {/* A closed account takes no note: what admins wrote about the person was erased. */}
                        {!isClosedAccount(r.accountId) && (
                          <Button spacing="compact" appearance="subtle" onClick={() => openNote(r)} isDisabled={!gate.allowed}>
                            {r.note ? 'Note ✓' : 'Note'}
                          </Button>
                        )}
                      </Inline>
                      {r.note && <Text size="small">{r.note}</Text>}
                    </Stack>
                  ),
                },
              ],
            }))}
            rowsPerPage={25}
            emptyView={<Text>No users match these filters.</Text>}
          />

          {/* UI Kit allows one Frame per module, so the evidence download lives here
              and offers every review; the Past reviews tab has none. */}
          <Frame key={`${review.id}-${review.status}`} resource="export-frame" />
        </Stack>
      )}

      <ModalTransition>
        {removeAsk && (
          <Modal onClose={() => setRemoveAsk(null)}>
            <ModalHeader>
              <ModalTitle appearance="warning">
                {removeAsk.length === 1
                  ? `Remove the review from ${fmtDate(removeAsk[0].generatedAt)}?`
                  : `Remove ${removeAsk.length} reviews that are not signed off?`}
              </ModalTitle>
            </ModalHeader>
            <ModalBody>
              <Stack space="space.100">
                <Text>
                  The app keeps 12 reviews. When the new snapshot is saved,{' '}
                  {removeAsk.length === 1
                    ? `the review from ${fmtDate(removeAsk[0].generatedAt)}, which is not signed off, is removed with its decisions and notes.`
                    : `the reviews from ${removeAsk.map((r) => fmtDate(r.generatedAt)).join(', ')}, which are not signed off, are removed with their decisions and notes.`}
                </Text>
                <Text>To keep a review, cancel, then open it under Past reviews and sign it off, or download its evidence first.</Text>
              </Stack>
            </ModalBody>
            <ModalFooter>
              <Button appearance="subtle" onClick={() => setRemoveAsk(null)}>
                Cancel
              </Button>
              <Button appearance="warning" onClick={() => start(removeAsk.map((r) => r.id))}>
                Start the review
              </Button>
            </ModalFooter>
          </Modal>
        )}
      </ModalTransition>

      <ModalTransition>
        {confirmOpen && review && (
          <Modal onClose={() => setConfirmOpen(false)}>
            <ModalHeader>
              <ModalTitle>Sign off this review?</ModalTitle>
            </ModalHeader>
            <ModalBody>
              <Stack space="space.100">
                <Text>
                  {liveStats.keep} keep · {liveStats.remove} remove · {liveStats.flag} follow up
                  {liveStats.undecided ? ` · ${liveStats.undecided} undecided` : ''}.
                </Text>
                {liveStats.undecided > 0 && (
                  <Text>
                    {plural(liveStats.undecided, 'user is', 'users are')} still undecided. They will be recorded as undecided in
                    the evidence file.
                  </Text>
                )}
                <Text>
                  The review is stamped with your name and the time. Nothing on your site changes; the Remove list is yours
                  to act on. You can reopen the review later.
                </Text>
              </Stack>
            </ModalBody>
            <ModalFooter>
              <Button appearance="subtle" onClick={() => setConfirmOpen(false)}>
                Cancel
              </Button>
              <Button appearance="primary" onClick={complete}>
                Sign off
              </Button>
            </ModalFooter>
          </Modal>
        )}
      </ModalTransition>

      <ModalTransition>
        {noteFor && (
          <Modal onClose={() => setNoteFor(null)}>
            <ModalHeader>
              <ModalTitle>Note for {noteFor.displayName}</ModalTitle>
            </ModalHeader>
            <ModalBody>
              <Stack space="space.100">
                <Label labelFor="note">Why this decision, or what to follow up</Label>
                <Textfield
                  id="note"
                  name="note"
                  defaultValue={noteText}
                  maxLength={MAX_NOTE}
                  placeholder="e.g. Contractor, contract ends 31 Dec"
                  onChange={(e) => setNoteText(e?.target?.value ?? '')}
                />
                {!noteFor.decision && <Text size="small">This person has no decision yet. Saving a note marks them Follow up.</Text>}
              </Stack>
            </ModalBody>
            <ModalFooter>
              <Button appearance="subtle" onClick={() => setNoteFor(null)}>
                Cancel
              </Button>
              <Button
                appearance="primary"
                onClick={() => {
                  const row = noteFor;
                  setNoteFor(null);
                  decide(row, row.decision ?? 'flag', noteText);
                }}
              >
                Save note
              </Button>
            </ModalFooter>
          </Modal>
        )}
      </ModalTransition>
    </Stack>
  );
}

// ---------------------------------------------------------------------------
// Groups tab
// ---------------------------------------------------------------------------

const GROUP_VIEWS = [
  { label: 'All groups', value: '' },
  { label: 'Grant a Jira product', value: 'grants' },
  { label: 'Admin groups', value: 'admin' },
  { label: 'Empty groups', value: 'empty' },
];

function GroupsPanel({ review }) {
  const [query, setQuery] = useState('');
  const [searchVersion, setSearchVersion] = useState(0);
  const [view, setView] = useState(GROUP_VIEWS[0]);
  const groups = review?.groups ?? [];
  const q = query.trim().toLowerCase();
  const visible = groups.filter(
    (g) =>
      (!q || g.name.toLowerCase().includes(q)) &&
      (!view.value || (view.value === 'grants' ? g.products.length > 0 : view.value === 'admin' ? g.admin : g.empty))
  );
  if (!review) return <Text>Start a review to see the site's groups.</Text>;
  return (
    <Stack space="space.150">
      <Text>
        Every group on the site at the time of the snapshot ({fmtDate(review.generatedAt)}), including empty ones. "Grants"
        is the Jira products that Jira's application roles say the group gives access to; other products, such as
        Confluence, are not read. Admin groups are recognised by name.
      </Text>
      <Inline space="space.100" alignBlock="end" shouldWrap>
        <Box xcss={{ minWidth: '220px' }}>
          <Label labelFor="group-search">Search</Label>
          <Textfield key={`gs-${searchVersion}`} id="group-search" name="group-search" defaultValue={query} placeholder="Group name" onChange={(e) => setQuery(e?.target?.value ?? '')} />
        </Box>
        <Box xcss={{ minWidth: '180px' }}>
          <Label labelFor="group-view">Show</Label>
          <Select id="group-view" options={GROUP_VIEWS} value={view} onChange={(v) => setView(v ?? GROUP_VIEWS[0])} />
        </Box>
        {(query || view.value) && (
          <Button
            appearance="subtle"
            onClick={() => {
              setQuery('');
              setSearchVersion((v) => v + 1);
              setView(GROUP_VIEWS[0]);
            }}
          >
            Clear filters
          </Button>
        )}
      </Inline>
      <Text>
        Showing {visible.length} of {groups.length} · {groups.filter((g) => g.empty).length} empty ·{' '}
        {groups.filter((g) => g.products.length).length} grant a Jira product
      </Text>
      <DynamicTable
        head={{
          cells: [
            { key: 'name', content: 'Group', isSortable: true },
            { key: 'grants', content: 'Grants', isSortable: true },
            { key: 'members', content: 'Members', isSortable: true },
            { key: 'review', content: 'In this review', isSortable: true },
          ],
        }}
        rows={visible.map((g) => ({
          key: g.id,
          cells: [
            {
              key: `name-${g.name.toLowerCase()}`,
              content: (
                <Inline space="space.050" alignBlock="center">
                  <Text>{g.name}</Text>
                  {g.admin && <Lozenge appearance="new">Admin</Lozenge>}
                  {g.empty && <Lozenge>Empty</Lozenge>}
                </Inline>
              ),
            },
            { key: `grants-${g.products.join(',') || '~'}`, content: g.products.join(', ') || '—' },
            { key: `members-${String(g.members).padStart(6, '0')}`, content: g.members },
            { key: `review-${String(g.licensedMembers).padStart(6, '0')}`, content: g.licensedMembers },
          ],
        }))}
        rowsPerPage={25}
        defaultSortKey="review"
        defaultSortOrder="DESC"
        emptyView={<Text>No groups match.</Text>}
      />
    </Stack>
  );
}

// ---------------------------------------------------------------------------
// Past reviews tab
// ---------------------------------------------------------------------------

function PastReviewsPanel({ reviews, currentId, onOpen, onDelete, busy }) {
  if (!reviews.length) return <Text>No reviews yet.</Text>;
  return (
    <Stack space="space.150">
      <Text>
        The last {reviews.length} {reviews.length === 1 ? 'review' : 'reviews'}. Open one to see it in the Review tab; the
        evidence download there follows the review you open. The app keeps 12 reviews: a new snapshot removes the oldest
        review that is not signed off, and a signed-off review is only removed when you delete it.
      </Text>
      <DynamicTable
        head={{
          cells: [
            { key: 'when', content: 'Snapshot' },
            { key: 'status', content: 'Status' },
            { key: 'users', content: 'Users' },
            { key: 'admins', content: 'In admin groups' },
            { key: 'inactive', content: 'No activity' },
            { key: 'decisions', content: 'Decisions' },
            { key: 'act', content: '' },
          ],
        }}
        rows={reviews.map((r) => ({
          key: r.id,
          cells: [
            { key: 'when', content: fmtTime(r.generatedAt) },
            {
              key: 'status',
              content: (
                <Stack space="space.025">
                  <Lozenge appearance={r.status === 'complete' ? 'success' : 'inprogress'}>{r.status === 'complete' ? 'Signed off' : 'Open'}</Lozenge>
                  {r.status === 'complete' && <Text size="small">{fmtDate(r.completedAt)}</Text>}
                  {r.status !== 'complete' && (r.signoffs ?? []).length > 0 && (
                    <Text size="small">Reopened {fmtDate(r.signoffs[r.signoffs.length - 1].reopenedAt)}</Text>
                  )}
                </Stack>
              ),
            },
            { key: 'users', content: r.counts?.users ?? '—' },
            { key: 'admins', content: r.counts?.admins ?? '—' },
            { key: 'inactive', content: r.counts?.inactive ?? '—' },
            {
              key: 'decisions',
              content:
                r.status === 'complete' && r.stats
                  ? `${r.stats.keep} keep · ${r.stats.remove} remove · ${r.stats.flag} follow up${r.stats.undecided ? ` · ${r.stats.undecided} undecided` : ''}`
                  : '—',
            },
            {
              key: 'act',
              content: (
                <Inline space="space.050">
                  <Button spacing="compact" onClick={() => onOpen(r.id)} isDisabled={r.id === currentId}>
                    {r.id === currentId ? 'Opened' : 'Open'}
                  </Button>
                  <Button spacing="compact" appearance="subtle" onClick={() => onDelete(r)} isDisabled={busy}>
                    Delete
                  </Button>
                </Inline>
              ),
            },
          ],
        }))}
      />
    </Stack>
  );
}

// ---------------------------------------------------------------------------
// App
// ---------------------------------------------------------------------------

const App = () => {
  const [ctx, setCtx] = useState(null);
  const [status, setStatus] = useState(null);
  const [currentId, setCurrentId] = useState(null);
  const [data, setData] = useState(null);
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState(null);
  const [busy, setBusy] = useState(false);
  const [toDelete, setToDelete] = useState(null);
  const [deleteError, setDeleteError] = useState(null);
  const [statusError, setStatusError] = useState(false);
  const [statusNote, setStatusNote] = useState(null);

  useEffect(() => {
    view
      .getContext()
      .then(setCtx)
      .catch(() => setCtx({}));
  }, []);

  // Polled on a timer while a snapshot runs, so a transient failure must not
  // throw into the interval and must not blank out what is already on screen.
  // When Jira could not answer the administrator check just now (`limited`),
  // the page keeps what it shows and says so.
  const refresh = useCallback(async () => {
    try {
      const res = await invoke('getStatus');
      if (res?.limited) {
        setStatusNote(res.error);
        return res;
      }
      setStatus(res);
      setStatusNote(null);
      setStatusError(false);
      return res;
    } catch {
      setStatusError(true);
      return null;
    }
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  // The newest review is the one to show, unless the admin opened another. A
  // snapshot that has just finished is opened once; after that the admin's
  // own choice stands, even though the scan record keeps naming that run.
  const latestId = status?.reviews?.[0]?.id ?? null;
  const finishedRun = status?.state?.status === 'complete' ? status.state.reviewId : null;
  const autoOpened = useRef(null);
  useEffect(() => {
    if (!currentId && latestId) setCurrentId(latestId);
    if (finishedRun && latestId === finishedRun && autoOpened.current !== finishedRun) {
      autoOpened.current = finishedRun;
      if (currentId !== finishedRun) setCurrentId(finishedRun);
    }
  }, [latestId, finishedRun, currentId]);

  // A review arrives in pages; the table fills as they land. Switching review
  // mid-load abandons the earlier load.
  //
  // `keepNames`: after a bulk decision, a sign-off or a reopen the people are
  // the same, so the rows are read again without names (Jira is asked only
  // about the admins who decided or signed) and the page keeps the names it
  // has. If a row comes back that the page has no name for, the review is
  // read again in full.
  const loadSeq = useRef(0);
  const shown = useRef({ id: null, rows: [] });
  shown.current = { id: data?.review?.id ?? null, rows };
  const reload = useCallback(
    async ({ keepNames = false } = {}) => {
      if (!currentId) return;
      const seq = ++loadSeq.current;
      const current = () => seq === loadSeq.current;
      const read = async (page, known) => {
        const res = await invoke('getReview', { reviewId: currentId, page, ...(known ? { names: false } : {}) });
        if (!res?.ok) throw refused(res);
        if (!known) return res;
        const rows = (res.rows ?? []).map((r) => {
          const had = known.get(r.accountId);
          return r.displayName == null && had?.displayName != null ? { ...r, displayName: had.displayName, email: had.email ?? null } : r;
        });
        if (rows.some((r) => r.displayName == null)) throw Object.assign(new Error('a row the page has no name for'), { unnamed: true });
        return { ...res, rows };
      };
      const load = async (known) => {
        const first = await read(0, known);
        if (!current()) return;
        if (known) {
          // The rows on screen stay until every page is back, then change at once.
          const all = [...first.rows];
          for (let p = 1; p < (first.pages ?? 1); p++) {
            const res = await read(p, known);
            if (!current()) return;
            all.push(...res.rows);
          }
          setData((prev) => ({ ...first, review: { ...first.review, gone: first.review?.gone ?? prev?.review?.gone ?? [] } }));
          setRows(all);
          return;
        }
        setData(first);
        setRows(first.rows ?? []);
        for (let p = 1; p < (first.pages ?? 1); p++) {
          const res = await read(p, null);
          if (!current()) return;
          setRows((prev) => prev.concat(res.rows ?? []));
        }
      };
      const known = keepNames && shown.current.id === currentId ? new Map(shown.current.rows.map((r) => [r.accountId, r])) : null;
      setLoading(true);
      setLoadError(null);
      try {
        try {
          await load(known);
        } catch (err) {
          if (!err?.unnamed) throw err;
          await load(null);
        }
      } catch (err) {
        if (current()) setLoadError(failText('Could not load the review', err));
      } finally {
        if (current()) setLoading(false);
      }
    },
    [currentId]
  );

  useEffect(() => {
    reload();
  }, [reload]);

  const deleteReview = async () => {
    const r = toDelete;
    setToDelete(null);
    setBusy(true);
    setDeleteError(null);
    try {
      const res = await invoke('deleteReview', { reviewId: r.id });
      if (!res?.ok) throw refused(res);
      await refresh();
      if (r.id === currentId) {
        setCurrentId(null);
        setData(null);
        setRows([]);
      }
    } catch (err) {
      setDeleteError(failText('Could not delete the review', err));
    } finally {
      setBusy(false);
    }
  };

  const gate = licenseGate(ctx?.license, ctx?.environmentType);
  const trialEnds =
    gate.reason === 'trial' && ctx?.license?.trialEndDate
      ? new Date(ctx.license.trialEndDate).toISOString().slice(0, 10)
      : null;

  if (status?.forbidden) {
    return (
      <SectionMessage appearance="error" title="Access denied">
        <Text>{status.error}</Text>
      </SectionMessage>
    );
  }

  return (
    <Stack space="space.200">
      {!gate.allowed && (
        <SectionMessage appearance="warning" title="Subscription needed">
          <Stack space="space.100">
            <Text>{licenseMessage(gate, ctx?.license)}</Text>
            <Text>
              You can still open your reviews, download the evidence files and delete reviews. Starting a review,
              decisions, sign-off and reopening need a subscription.
            </Text>
          </Stack>
        </SectionMessage>
      )}
      {trialEnds && (
        <SectionMessage appearance="information">
          <Text>Your free trial runs until {trialEnds}.</Text>
        </SectionMessage>
      )}
      {deleteError && (
        <SectionMessage appearance="warning">
          <Text>{deleteError}</Text>
        </SectionMessage>
      )}
      {statusError && !status && (
        <SectionMessage appearance="error" title="Could not load your reviews">
          <Text>The app did not answer. Your reviews are still stored. Refresh the page to try again.</Text>
        </SectionMessage>
      )}
      {statusNote && (
        <SectionMessage appearance="warning">
          <Text>{statusNote}</Text>
        </SectionMessage>
      )}
      <Tabs id="access-review-tabs">
        <TabList>
          <Tab>Review</Tab>
          <Tab>Groups</Tab>
          <Tab>Past reviews</Tab>
        </TabList>
        <TabPanel>
          <Box xcss={{ paddingTop: 'space.200', width: '100%' }}>
            <ReviewPanel
              gate={gate}
              status={status}
              refresh={refresh}
              review={data?.review ?? null}
              rows={rows}
              setRows={setRows}
              reload={reload}
              loading={loading}
              loadError={loadError}
            />
          </Box>
        </TabPanel>
        <TabPanel>
          <Box xcss={{ paddingTop: 'space.200', width: '100%' }}>
            <GroupsPanel review={data?.review ?? null} />
          </Box>
        </TabPanel>
        <TabPanel>
          <Box xcss={{ paddingTop: 'space.200', width: '100%' }}>
            <PastReviewsPanel reviews={status?.reviews ?? []} currentId={currentId} onOpen={setCurrentId} onDelete={setToDelete} busy={busy} />
          </Box>
        </TabPanel>
      </Tabs>

      <ModalTransition>
        {toDelete && (
          <Modal onClose={() => setToDelete(null)}>
            <ModalHeader>
              <ModalTitle appearance="danger">Delete the review from {fmtDate(toDelete.generatedAt)}?</ModalTitle>
            </ModalHeader>
            <ModalBody>
              <Text>Its snapshot, decisions and notes are removed from the app. Download the evidence file first if you need it.</Text>
            </ModalBody>
            <ModalFooter>
              <Button appearance="subtle" onClick={() => setToDelete(null)}>
                Cancel
              </Button>
              <Button appearance="danger" onClick={deleteReview}>
                Delete
              </Button>
            </ModalFooter>
          </Modal>
        )}
      </ModalTransition>
    </Stack>
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
