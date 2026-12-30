import { createHash } from 'node:crypto';

export const CAMPAIGN = Object.freeze({
  key: 'rich-janitor-2026-12-29',
  subject: 'the rich janitor story',
  marker: 'rich-janitor-v1',
  testEmail: 'delivered@resend.dev',
  malformed: Object.freeze({
    firstId: 1029,
    lastId: 1860,
    count: 832,
    subject: 'The Rich Janitor secret',
    createdAt: '2026-12-28T00:34:10.854955Z',
    scheduledAt: '2026-12-31T00:05:00.000Z'
  })
});

export const normalizeEmail = value => String(value || '').trim().toLowerCase();

export const emailSha256 = value => createHash('sha256').update(normalizeEmail(value)).digest('hex');

export const campaignDedupeKey = (source, email, test = false) =>
  `campaign:${CAMPAIGN.key}:${test ? 'test:' : ''}${source}:${emailSha256(email)}`;

export const campaignCandidatesJson = rows => JSON.stringify((rows || []).map(row => ({
  lead_id: String(row.leadId),
  email: normalizeEmail(row.email),
  dedupe_key: String(row.dedupeKey)
})));

export function parseOrchestratorMode(argv = []) {
  const allowed = new Set(['--dry-run', '--queue-tests', '--execute']);
  const unknown = argv.filter(argument => !allowed.has(argument));
  if (unknown.length) throw new Error('Unknown campaign orchestrator option');
  const selected = argv.filter(argument => argument === '--queue-tests' || argument === '--execute');
  if (selected.length > 1) throw new Error('Choose only one mutating campaign mode');
  return selected[0] === '--queue-tests' ? 'queue-tests' : selected[0] === '--execute' ? 'execute' : 'dry-run';
}

export function buildGlobalAudience(snapshots) {
  const sourceOrder = ['cashtap', 'qlabs'];
  const globalBuyers = new Set();
  const globalUnsubscribed = new Set();
  const oldTestRecipients = new Set((snapshots.oldTestRecipients || []).map(row => normalizeEmail(row.email)).filter(Boolean));

  for (const source of sourceOrder) {
    for (const row of snapshots[source].buyers || []) {
      const email = normalizeEmail(row.email);
      if (email) globalBuyers.add(email);
    }
    for (const row of snapshots[source].unsubscribed || []) {
      const email = normalizeEmail(row.email);
      if (email) globalUnsubscribed.add(email);
    }
  }

  const assigned = new Map();
  const counts = {
    cashtapEligible: (snapshots.cashtap.eligible || []).length,
    qlabsEligible: (snapshots.qlabs.eligible || []).length,
    buyerSuppressions: 0,
    unsubscribeSuppressions: 0,
    oldTestSuppressions: 0,
    overlapSuppressions: 0
  };

  for (const source of sourceOrder) {
    for (const row of snapshots[source].eligible || []) {
      if (String(row.source || '').trim().toLowerCase() === 'campaign_test') continue;
      const email = normalizeEmail(row.email);
      if (!email) continue;
      if (globalBuyers.has(email)) { counts.buyerSuppressions++; continue; }
      if (globalUnsubscribed.has(email)) { counts.unsubscribeSuppressions++; continue; }
      if (oldTestRecipients.has(email)) { counts.oldTestSuppressions++; continue; }
      if (assigned.has(email)) { counts.overlapSuppressions++; continue; }
      assigned.set(email, {
        source,
        leadId: String(row.id),
        email,
        dedupeKey: campaignDedupeKey(source, email)
      });
    }
  }

  const recipients = [...assigned.values()];
  return {
    recipients,
    bySource: {
      cashtap: recipients.filter(row => row.source === 'cashtap'),
      qlabs: recipients.filter(row => row.source === 'qlabs')
    },
    counts: {
      ...counts,
      distinctBuyerEmails: globalBuyers.size,
      distinctUnsubscribedEmails: globalUnsubscribed.size,
      oldTestRecipientEmails: oldTestRecipients.size,
      finalRecipients: recipients.length,
      finalCashtapRecipients: recipients.filter(row => row.source === 'cashtap').length,
      finalQlabsRecipients: recipients.filter(row => row.source === 'qlabs').length
    }
  };
}

export const numericSummary = values => Object.fromEntries(
  Object.entries(values).map(([key, value]) => [key, Number(value || 0)])
);
