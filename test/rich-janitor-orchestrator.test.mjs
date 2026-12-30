import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CAMPAIGN,
  buildGlobalAudience,
  campaignCandidatesJson,
  campaignDedupeKey,
  parseOrchestratorMode
} from '../tools/rich-janitor-campaign-orchestrator-lib.mjs';

test('campaign orchestrator is dry-run by default and requires an explicit mutating mode', () => {
  assert.equal(parseOrchestratorMode([]), 'dry-run');
  assert.equal(parseOrchestratorMode(['--dry-run']), 'dry-run');
  assert.equal(parseOrchestratorMode(['--queue-tests']), 'queue-tests');
  assert.equal(parseOrchestratorMode(['--execute']), 'execute');
  assert.throws(() => parseOrchestratorMode(['--execute', '--queue-tests']));
  assert.throws(() => parseOrchestratorMode(['--send']));
});

test('global audience suppresses buyers, unsubscribers, old-test recipients, campaign tests, and overlaps', () => {
  const snapshot = {
    cashtap: {
      eligible: [
        { id: 1, email: 'keep@example.com', source: 'website' },
        { id: 2, email: 'buyer@example.com', source: 'website' },
        { id: 3, email: 'overlap@example.com', source: 'website' },
        { id: 4, email: CAMPAIGN.testEmail, source: 'campaign_test' }
      ],
      buyers: [{ email: 'buyer@example.com' }],
      unsubscribed: []
    },
    qlabs: {
      eligible: [
        { id: 5, email: 'overlap@example.com', source: 'checkout_abandon' },
        { id: 6, email: 'unsub@example.com', source: 'checkout_abandon' },
        { id: 7, email: 'oldtest@example.com', source: 'checkout_abandon' },
        { id: 8, email: 'qlabs@example.com', source: 'checkout_abandon' }
      ],
      buyers: [],
      unsubscribed: [{ email: 'UNSUB@example.com' }]
    },
    oldTestRecipients: [{ email: 'OldTest@example.com' }]
  };
  const audience = buildGlobalAudience(snapshot);
  assert.deepEqual(audience.bySource.cashtap.map(row => row.email), ['keep@example.com', 'overlap@example.com']);
  assert.deepEqual(audience.bySource.qlabs.map(row => row.email), ['qlabs@example.com']);
  assert.equal(audience.counts.buyerSuppressions, 1);
  assert.equal(audience.counts.unsubscribeSuppressions, 1);
  assert.equal(audience.counts.oldTestSuppressions, 1);
  assert.equal(audience.counts.overlapSuppressions, 1);
});

test('dedupe keys contain a SHA-256 digest instead of the recipient address', () => {
  const key = campaignDedupeKey('cashtap', ' Person@Example.com ');
  assert.match(key, /^campaign:rich-janitor-2026-12-29:cashtap:[a-f0-9]{64}$/);
  assert.equal(key.includes('person@example.com'), false);
  assert.equal(key, campaignDedupeKey('cashtap', 'person@example.com'));
  assert.notEqual(key, campaignDedupeKey('qlabs', 'person@example.com'));
});

test('database candidates use the exact snake-case fields expected by jsonb_to_recordset', () => {
  const payload=JSON.parse(campaignCandidatesJson([{leadId:'42',email:' Person@Example.com ',dedupeKey:'campaign:key'}]));
  assert.deepEqual(payload,[{lead_id:'42',email:'person@example.com',dedupe_key:'campaign:key'}]);
});
