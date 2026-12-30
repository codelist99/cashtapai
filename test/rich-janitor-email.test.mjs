import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { RICH_JANITOR_CAMPAIGN, renderRichJanitorEmail, richJanitorDeliveryBlockReason } from '../lib/rich-janitor-email.mjs';

const root = new URL('../', import.meta.url);
const read = file => readFile(new URL(file, root), 'utf8');

test('renders the fixed Rich Janitor campaign with safe personalization and fallbacks', () => {
  const unsubscribeUrl='https://www.aicashtap.online/api/unsubscribe?email=person%40example.com&token=signed';
  const rendered=renderRichJanitorEmail({first_name:'Pat <script>alert(1)</script>'},unsubscribeUrl);

  assert.equal(rendered.subject,'the rich janitor story');
  assert.equal(rendered.subject,RICH_JANITOR_CAMPAIGN.subject);
  assert.ok(rendered.html.includes(RICH_JANITOR_CAMPAIGN.posterUrl));
  assert.ok(rendered.html.includes(RICH_JANITOR_CAMPAIGN.videoUrl));
  assert.ok(rendered.html.includes(RICH_JANITOR_CAMPAIGN.checkoutUrl));
  assert.ok(rendered.html.includes(unsubscribeUrl.replaceAll('&','&amp;')));
  assert.ok(rendered.text.includes(RICH_JANITOR_CAMPAIGN.videoUrl));
  assert.ok(rendered.text.includes(RICH_JANITOR_CAMPAIGN.checkoutUrl));
  assert.ok(rendered.text.includes(unsubscribeUrl));
  assert.ok(!rendered.html.includes('<script>alert(1)</script>'));
  assert.ok(rendered.html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
});

test('blocks a queued campaign when its template, consent, buyer status, or address is no longer valid', () => {
  const valid={channel:'campaign_email',body:RICH_JANITOR_CAMPAIGN.marker,email_consent:true,unsubscribed:false,has_paid_order:false,recipient:'person@example.com',email:'Person@Example.com'};
  assert.equal(richJanitorDeliveryBlockReason(valid),'');
  assert.equal(richJanitorDeliveryBlockReason({...valid,body:'arbitrary-html'}),'Unknown campaign template');
  assert.equal(richJanitorDeliveryBlockReason({...valid,email_consent:false}),'Consent withdrawn');
  assert.equal(richJanitorDeliveryBlockReason({...valid,unsubscribed:true}),'Consent withdrawn');
  assert.equal(richJanitorDeliveryBlockReason({...valid,has_paid_order:true}),'Recipient purchased before send');
  assert.equal(richJanitorDeliveryBlockReason({...valid,email:'other@example.com'}),'Recipient address changed before send');
  assert.equal(richJanitorDeliveryBlockReason({channel:'email'}),'');
});

test('campaign queue storage and sender enforce dedupe and final eligibility checks', async () => {
  const [database,automation]=await Promise.all([read('lib/database.mjs'),read('lib/automation.mjs')]);

  assert.match(database,/ALTER TABLE messages ADD COLUMN IF NOT EXISTS dedupe_key/);
  assert.match(database,/CREATE UNIQUE INDEX IF NOT EXISTS messages_dedupe_unique/);
  assert.match(automation,/message\.channel==='campaign_email'/);
  assert.match(automation,/message\.body===RICH_JANITOR_CAMPAIGN\.marker/);
  assert.match(automation,/has_paid_order/);
  assert.match(automation,/richJanitorDeliveryBlockReason/);
  assert.match(automation,/message\.channel!=='sms'/);
  assert.match(automation,/idempotency-key/);
  assert.match(automation,/List-Unsubscribe-Post/);
});

test('story page is in the deployed public bundle and routes without changing checkout', async () => {
  const [server,page]=await Promise.all([read('server.mjs'),read('public/rich-janitor-story.html')]);
  assert.match(server,/rel==='\/rich-janitor-story'/);
  assert.match(server,/rel='\/public\/rich-janitor-story\.html'/);
  assert.match(page,/rich-janitor-story\.mp4/);
  assert.match(page,/rich-janitor-story-poster\.jpg/);
  assert.match(page,/https:\/\/www\.aicashtap\.online\/checkout/);
  assert.doesNotMatch(page,/__(?:VIDEO|POSTER)_URL__/);
});
