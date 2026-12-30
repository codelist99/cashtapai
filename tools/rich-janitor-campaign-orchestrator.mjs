import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { neon } from '@neondatabase/serverless';
import {
  CAMPAIGN,
  buildGlobalAudience,
  campaignCandidatesJson,
  campaignDedupeKey,
  normalizeEmail,
  numericSummary,
  parseOrchestratorMode
} from './rich-janitor-campaign-orchestrator-lib.mjs';

const parseEnv = text => Object.fromEntries(
  text.split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line && !line.startsWith('#') && line.includes('='))
    .map(line => {
      const separator = line.indexOf('=');
      const key = line.slice(0, separator).trim();
      let value = line.slice(separator + 1).trim();
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
      return [key, value];
    })
);

const here = dirname(fileURLToPath(import.meta.url));
let mode;
let databases;

async function configure() {
  mode = parseOrchestratorMode(process.argv.slice(2));
  const cashTapEnvPath = process.env.CASHTAP_CAMPAIGN_ENV_FILE || resolve(here, '../.env.local');
  const qLabsEnvPath = process.env.QLABS_CAMPAIGN_ENV_FILE || resolve(here, '../../getqlabs/.env.local');
  const [cashTapEnv, qLabsEnv] = await Promise.all([
    readFile(cashTapEnvPath, 'utf8').then(parseEnv),
    readFile(qLabsEnvPath, 'utf8').then(parseEnv)
  ]);
  if (!cashTapEnv.DATABASE_URL || !qLabsEnv.DATABASE_URL) throw new Error('Campaign databases are not configured');
  databases = {
    cashtap: neon(cashTapEnv.DATABASE_URL),
    qlabs: neon(qLabsEnv.DATABASE_URL)
  };
}

const eligibleSql = `SELECT id,LOWER(TRIM(email)) email,source
  FROM leads l
  WHERE email IS NOT NULL AND TRIM(email)<>''
    AND email_consent=TRUE AND unsubscribed=FALSE
    AND COALESCE(source,'')<>'campaign_test'
    AND NOT EXISTS(SELECT 1 FROM orders o WHERE o.lead_id=l.id AND o.status='paid')`;
const buyerSql = `SELECT DISTINCT LOWER(TRIM(l.email)) email
  FROM leads l JOIN orders o ON o.lead_id=l.id
  WHERE l.email IS NOT NULL AND TRIM(l.email)<>''
    AND COALESCE(l.source,'')<>'campaign_test' AND o.status='paid'`;
const unsubscribedSql = `SELECT DISTINCT LOWER(TRIM(email)) email
  FROM leads
  WHERE email IS NOT NULL AND TRIM(email)<>''
    AND COALESCE(source,'')<>'campaign_test' AND unsubscribed=TRUE`;

async function schemaReadiness(sql) {
  const [column, index] = await Promise.all([
    sql.query(`SELECT COUNT(*)::int count FROM information_schema.columns
      WHERE table_schema=current_schema() AND table_name='messages' AND column_name='dedupe_key'`),
    sql.query(`SELECT COUNT(*)::int count FROM pg_indexes
      WHERE schemaname=current_schema() AND tablename='messages' AND indexname='messages_dedupe_unique'`)
  ]);
  return Number(column[0]?.count) === 1 && Number(index[0]?.count) === 1;
}

async function readSnapshot() {
  const [cashEligible, cashBuyers, cashUnsubscribed, qEligible, qBuyers, qUnsubscribed, oldTestRecipients, malformed, cashSchema, qSchema] = await Promise.all([
    databases.cashtap.query(eligibleSql),
    databases.cashtap.query(buyerSql),
    databases.cashtap.query(unsubscribedSql),
    databases.qlabs.query(eligibleSql),
    databases.qlabs.query(buyerSql),
    databases.qlabs.query(unsubscribedSql),
    databases.qlabs.query(`SELECT LOWER(TRIM(recipient)) email FROM messages
      WHERE status='sent' AND subject=$1 AND id=$2`, [CAMPAIGN.malformed.subject, CAMPAIGN.malformed.firstId - 1]),
    databases.qlabs.query(`SELECT
        COUNT(*)::int total,
        COUNT(*) FILTER(WHERE channel='email' AND subject=$1)::int channel_subject,
        COUNT(*) FILTER(WHERE created_at=$2::timestamptz)::int created_match,
        COUNT(*) FILTER(WHERE scheduled_at=$3::timestamptz)::int scheduled_match,
        COUNT(*) FILTER(WHERE body LIKE '%[[video:https://www.getqlabs.dev/rich-janitor-secret|%')::int body_match,
        COUNT(*) FILTER(WHERE channel='email' AND subject=$1
          AND created_at=$2::timestamptz AND scheduled_at=$3::timestamptz
          AND body LIKE '%[[video:https://www.getqlabs.dev/rich-janitor-secret|%')::int matching,
        COUNT(*) FILTER(WHERE status='scheduled')::int scheduled,
        COUNT(*) FILTER(WHERE status='cancelled' AND error=$4)::int replaced
      FROM messages WHERE id BETWEEN $5 AND $6`, [
        CAMPAIGN.malformed.subject,
        CAMPAIGN.malformed.createdAt,
        CAMPAIGN.malformed.scheduledAt,
        `Replaced by ${CAMPAIGN.key}`,
        CAMPAIGN.malformed.firstId,
        CAMPAIGN.malformed.lastId
      ]),
    schemaReadiness(databases.cashtap),
    schemaReadiness(databases.qlabs)
  ]);

  const audience = buildGlobalAudience({
    cashtap: { eligible: cashEligible, buyers: cashBuyers, unsubscribed: cashUnsubscribed },
    qlabs: { eligible: qEligible, buyers: qBuyers, unsubscribed: qUnsubscribed },
    oldTestRecipients
  });
  const malformedCounts = malformed[0] || {};
  const malformedReady = Number(malformedCounts.total) === CAMPAIGN.malformed.count
    && Number(malformedCounts.matching) === CAMPAIGN.malformed.count
    && (Number(malformedCounts.scheduled) === CAMPAIGN.malformed.count || Number(malformedCounts.replaced) === CAMPAIGN.malformed.count);

  return {
    audience,
    readiness: {
      schemaReadySources: Number(cashSchema) + Number(qSchema),
      malformedQueueReady: Number(malformedReady),
      malformedRows: Number(malformedCounts.total || 0),
      malformedChannelSubjectRows: Number(malformedCounts.channel_subject || 0),
      malformedCreatedRows: Number(malformedCounts.created_match || 0),
      malformedScheduledTimestampRows: Number(malformedCounts.scheduled_match || 0),
      malformedBodyRows: Number(malformedCounts.body_match || 0),
      malformedMatchingRows: Number(malformedCounts.matching || 0),
      malformedScheduledRows: Number(malformedCounts.scheduled || 0),
      malformedReplacedRows: Number(malformedCounts.replaced || 0)
    },
    executable: cashSchema && qSchema && malformedReady
  };
}

const queueCandidateSql = `WITH candidates AS (
    SELECT candidate.lead_id,candidate.email,candidate.dedupe_key
    FROM jsonb_to_recordset($1::jsonb) AS candidate(lead_id bigint,email text,dedupe_key text)
  ), inserted AS (
    INSERT INTO messages(lead_id,channel,recipient,subject,body,status,scheduled_at,created_at,dedupe_key)
    SELECT l.id,'campaign_email',LOWER(TRIM(l.email)),$2,$3,'scheduled',$4::timestamptz,NOW(),candidate.dedupe_key
    FROM candidates candidate JOIN leads l ON l.id=candidate.lead_id
    WHERE LOWER(TRIM(l.email))=candidate.email
      AND COALESCE(l.source,'')<>'campaign_test'
      AND l.email_consent=TRUE AND l.unsubscribed=FALSE
      AND NOT EXISTS(SELECT 1 FROM orders o WHERE o.lead_id=l.id AND o.status='paid')
    ON CONFLICT(dedupe_key) WHERE dedupe_key<>'' DO NOTHING
    RETURNING id
  ) SELECT (SELECT COUNT(*)::int FROM candidates) candidates,
      (SELECT COUNT(*)::int FROM inserted) queued`;

async function queueTests() {
  const results = {};
  for (const [source, sql] of Object.entries(databases)) {
    const dedupeKey = campaignDedupeKey(source, CAMPAIGN.testEmail, true);
    const transaction = await sql.transaction(tx => [tx.query(`WITH test_lead AS (
        INSERT INTO leads(email,first_name,last_name,source,status,email_consent,sms_consent,unsubscribed,created_at,updated_at)
        VALUES($1,'Resend','Delivered Test','campaign_test','new',TRUE,FALSE,FALSE,NOW(),NOW())
        ON CONFLICT(email) DO UPDATE SET source='campaign_test',email_consent=TRUE,unsubscribed=FALSE,updated_at=NOW()
        RETURNING id,email
      ), inserted AS (
        INSERT INTO messages(lead_id,channel,recipient,subject,body,status,scheduled_at,created_at,dedupe_key)
        SELECT l.id,'campaign_email',LOWER(TRIM(l.email)),$2,$3,'scheduled',NOW(),NOW(),$4
        FROM test_lead l
        WHERE NOT EXISTS(SELECT 1 FROM orders o WHERE o.lead_id=l.id AND o.status='paid')
        ON CONFLICT(dedupe_key) WHERE dedupe_key<>'' DO NOTHING
        RETURNING id
      ) SELECT (SELECT COUNT(*)::int FROM test_lead) test_leads,
          (SELECT COUNT(*)::int FROM inserted) queued`, [
      CAMPAIGN.testEmail,
      CAMPAIGN.subject,
      CAMPAIGN.marker,
      dedupeKey
    ])]);
    results[`${source}TestLeads`] = Number(transaction[0][0]?.test_leads || 0);
    results[`${source}TestMessagesQueued`] = Number(transaction[0][0]?.queued || 0);
  }
  return numericSummary(results);
}

async function readCampaignStatuses() {
  const summary = {};
  for (const [source, sql] of Object.entries(databases)) {
    const rows = await sql.query(`SELECT status,COUNT(*)::int count
      FROM messages
      WHERE dedupe_key LIKE $1 OR dedupe_key LIKE $2
      GROUP BY status`, [
      `campaign:${CAMPAIGN.key}:${source}:%`,
      `campaign:${CAMPAIGN.key}:test:${source}:%`
    ]);
    for (const row of rows) summary[`${source}Campaign${String(row.status || 'unknown').replace(/[^a-z0-9]+/gi, '_')}`] = Number(row.count || 0);
  }
  return numericSummary(summary);
}

async function executeCampaign(snapshot) {
  if (!snapshot.executable) throw new Error('Campaign preflight did not pass');
  const scheduledAt = new Date(Date.now() + 2 * 60 * 1000).toISOString();
  const qCandidates = campaignCandidatesJson(snapshot.audience.bySource.qlabs);
  const qResult = await databases.qlabs.transaction(tx => [tx.query(`WITH fingerprint AS (
      SELECT
        COUNT(*)::int total,
        COUNT(*) FILTER(WHERE channel='email' AND subject=$1
          AND created_at=$2::timestamptz AND scheduled_at=$3::timestamptz
          AND body LIKE '%[[video:https://www.getqlabs.dev/rich-janitor-secret|%')::int matching,
        COUNT(*) FILTER(WHERE status='scheduled')::int scheduled,
        COUNT(*) FILTER(WHERE status='cancelled' AND error=$4)::int replaced
      FROM messages WHERE id BETWEEN $5 AND $6
    ), guard AS (
      SELECT total=$7 AND matching=$7 AND (scheduled=$7 OR replaced=$7) ok FROM fingerprint
    ), cancelled AS (
      UPDATE messages SET status='cancelled',error=$4
      WHERE id BETWEEN $5 AND $6 AND status='scheduled'
        AND channel='email' AND subject=$1
        AND created_at=$2::timestamptz AND scheduled_at=$3::timestamptz
        AND body LIKE '%[[video:https://www.getqlabs.dev/rich-janitor-secret|%'
        AND (SELECT ok FROM guard)
      RETURNING id
    ), candidates AS (
      SELECT candidate.lead_id,candidate.email,candidate.dedupe_key
      FROM jsonb_to_recordset($8::jsonb) AS candidate(lead_id bigint,email text,dedupe_key text)
    ), inserted AS (
      INSERT INTO messages(lead_id,channel,recipient,subject,body,status,scheduled_at,created_at,dedupe_key)
      SELECT l.id,'campaign_email',LOWER(TRIM(l.email)),$9,$10,'scheduled',$11::timestamptz,NOW(),candidate.dedupe_key
      FROM candidates candidate JOIN leads l ON l.id=candidate.lead_id
      WHERE (SELECT ok FROM guard)
        AND LOWER(TRIM(l.email))=candidate.email
        AND COALESCE(l.source,'')<>'campaign_test'
        AND l.email_consent=TRUE AND l.unsubscribed=FALSE
        AND NOT EXISTS(SELECT 1 FROM orders o WHERE o.lead_id=l.id AND o.status='paid')
      ON CONFLICT(dedupe_key) WHERE dedupe_key<>'' DO NOTHING
      RETURNING id
    ) SELECT (SELECT ok::int FROM guard) guard_passed,
        (SELECT COUNT(*)::int FROM cancelled) cancelled,
        (SELECT COUNT(*)::int FROM inserted) queued`, [
    CAMPAIGN.malformed.subject,
    CAMPAIGN.malformed.createdAt,
    CAMPAIGN.malformed.scheduledAt,
    `Replaced by ${CAMPAIGN.key}`,
    CAMPAIGN.malformed.firstId,
    CAMPAIGN.malformed.lastId,
    CAMPAIGN.malformed.count,
    qCandidates,
    CAMPAIGN.subject,
    CAMPAIGN.marker,
    scheduledAt
  ])]);
  if (Number(qResult[0][0]?.guard_passed) !== 1) throw new Error('Malformed QLabs queue fingerprint changed');

  const cashCandidates = campaignCandidatesJson(snapshot.audience.bySource.cashtap);
  const cashResult = await databases.cashtap.transaction(tx => [tx.query(queueCandidateSql, [
    cashCandidates,
    CAMPAIGN.subject,
    CAMPAIGN.marker,
    scheduledAt
  ])]);

  return numericSummary({
    qlabsMalformedCancelled: qResult[0][0]?.cancelled,
    qlabsCampaignQueued: qResult[0][0]?.queued,
    cashtapCampaignQueued: cashResult[0][0]?.queued,
    totalCampaignQueued: Number(qResult[0][0]?.queued || 0) + Number(cashResult[0][0]?.queued || 0)
  });
}

try {
  await configure();
  const snapshot = await readSnapshot();
  if (mode === 'dry-run') {
    console.log(JSON.stringify(numericSummary({ ...snapshot.audience.counts, ...snapshot.readiness, ...await readCampaignStatuses() }), null, 2));
  } else if (mode === 'queue-tests') {
    if (snapshot.readiness.schemaReadySources !== 2) throw new Error('Campaign message dedupe schema is not ready');
    console.log(JSON.stringify(await queueTests(), null, 2));
  } else {
    console.log(JSON.stringify(await executeCampaign(snapshot), null, 2));
  }
} catch {
  console.error(JSON.stringify({ campaignOrchestratorErrors: 1 }));
  process.exitCode = 1;
}
