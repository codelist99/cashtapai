import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const root = new URL('../', import.meta.url);
const read = file => readFile(new URL(file, root), 'utf8');

const sections = [
  'Payment Authorization &amp; Fraudulent Chargeback Agreement',
  'By checking this box and completing my purchase, I acknowledge and agree to the following:',
  'I authorize this $17 one-time charge and the secure storage of my payment method with Commas for optional one-click upgrades that I voluntarily select and authorize on subsequent pages.',
  'I acknowledge that transaction information, including my IP address, device information, payment authentication records, checkout acceptance, and purchase history, may be recorded and retained for transaction verification, security, and fraud prevention.',
  "I understand that I may contact customer support directly for assistance, billing concerns, or refund requests in accordance with the company's refund policy.",
  'I understand that knowingly submitting a false or fraudulent payment dispute, misrepresenting an authorized transaction as unauthorized, or intentionally seeking duplicate reimbursement constitutes prohibited conduct.',
  'Where legally permitted and enforceable, the company may seek recovery of up to $500 in reasonable administrative and investigative expenses, as well as additional actual damages, chargeback fees, collection expenses, court costs, and reasonable attorney fees.',
  'Nothing in this agreement limits my lawful consumer protection or legitimate payment dispute rights.'
];

test('checkout keeps consent required and opens the agreement without submitting', async () => {
  const [html, js, css] = await Promise.all([
    read('public/checkout.html'),
    read('public/checkout.js'),
    read('public/checkout.css')
  ]);

  assert.match(html, /id="consent" type="checkbox" required aria-labelledby="paymentAgreementLink"/);
  assert.match(html, /id="paymentAgreementLink" class="agreement-link" type="button"/);
  assert.match(html, /<dialog id="paymentAgreementDialog"[^>]*aria-modal="true"/);
  for (const section of sections) assert.ok(html.includes(section), `missing agreement text: ${section}`);

  assert.match(js, /agreementLink\.addEventListener\('click',\(\)=>agreementDialog\.showModal\(\)\)/);
  assert.match(js, /if\(!form\.reportValidity\(\)\)return/);
  assert.match(js, /showSubmitButton:false/);
  assert.match(js, /payment_authorization_accepted:Boolean\(authorizationAcceptedAt\)/);
  assert.match(js, /payment_authorization_version:agreementVersion/);
  assert.match(css, /\.agreement-link\{[^}]*text-decoration:underline/);
});

test('successful Commas completion can persist one immutable authorization snapshot', async () => {
  const [server, database] = await Promise.all([
    read('server.mjs'),
    read('lib/database.mjs')
  ]);

  assert.match(server, /cashtap-payment-authorization-v1-2026-12-29/);
  assert.match(server, /paymentAuthorizationSha256=crypto\.createHash\('sha256'\)/);
  assert.match(server, /input\.payment_authorization_accepted===true/);
  assert.match(server, /ON CONFLICT\(transaction_id\) DO NOTHING/);
  assert.match(server, /Payment authorization audit write failed/);
  assert.match(database, /CREATE TABLE IF NOT EXISTS payment_authorization_acceptances/);
  assert.match(database, /transaction_id TEXT NOT NULL UNIQUE/);
  assert.match(database, /customer_snapshot JSONB NOT NULL/);
});
