export const RICH_JANITOR_CAMPAIGN = Object.freeze({
  key: 'rich-janitor-2026-12-29',
  marker: 'rich-janitor-v1',
  subject: 'the rich janitor story',
  checkoutUrl: 'https://www.aicashtap.online/checkout',
  videoUrl: 'https://www.aicashtap.online/rich-janitor-story',
  posterUrl: 'https://w4dy81gdv75imypy.public.blob.vercel-storage.com/media/rich-janitor-story-poster.jpg'
});

const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, character => ({
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;'
}[character]));

const normalizeEmail = value => String(value || '').trim().toLowerCase();

export function richJanitorDeliveryBlockReason(message = {}) {
  if (message.channel !== 'campaign_email') return '';
  if (message.body !== RICH_JANITOR_CAMPAIGN.marker) return 'Unknown campaign template';
  if (message.unsubscribed || !message.email_consent) return 'Consent withdrawn';
  if (message.has_paid_order) return 'Recipient purchased before send';
  if (!normalizeEmail(message.recipient) || normalizeEmail(message.recipient) !== normalizeEmail(message.email)) return 'Recipient address changed before send';
  return '';
}

export function renderRichJanitorEmail(lead = {}, unsubscribeUrl = '') {
  const firstName = String(lead.first_name || '').trim();
  const greeting = firstName ? `Hi ${escapeHtml(firstName)},` : 'Hi,';
  const textGreeting = firstName ? `Hi ${firstName.replace(/[\r\n]+/g, ' ')},` : 'Hi,';
  const unsubscribe = escapeHtml(unsubscribeUrl);
  const { checkoutUrl, videoUrl, posterUrl } = RICH_JANITOR_CAMPAIGN;

  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${RICH_JANITOR_CAMPAIGN.subject}</title></head>
<body style="margin:0;background:#eef3f8;font-family:Arial,Helvetica,sans-serif;color:#172033">
  <div style="display:none;max-height:0;overflow:hidden;opacity:0">A short story about noticing opportunity in everyday places.</div>
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#eef3f8">
    <tr><td align="center" style="padding:28px 12px">
      <table role="presentation" width="620" cellspacing="0" cellpadding="0" style="width:100%;max-width:620px;background:#ffffff;border:1px solid #dce4ec;border-radius:16px;overflow:hidden">
        <tr><td style="padding:32px 32px 18px">
          <div style="font-size:13px;letter-spacing:1.7px;text-transform:uppercase;color:#168555;font-weight:800">CashTap AI</div>
          <h1 style="margin:10px 0 18px;font-size:34px;line-height:1.12;color:#0d2846">The Rich Janitor Story</h1>
          <p style="margin:0 0 16px;font-size:17px;line-height:1.6">${greeting}</p>
          <p style="margin:0 0 16px;font-size:17px;line-height:1.6">Some opportunities are easy to overlook because they show up in ordinary places.</p>
          <p style="margin:0 0 22px;font-size:17px;line-height:1.6">This short story follows a janitor who learned to look at everyday problems differently—and shows why having the right tools can make the next step clearer.</p>
        </td></tr>
        <tr><td style="padding:0 32px 24px">
          <a href="${videoUrl}" style="display:block;text-decoration:none;border-radius:14px;overflow:hidden;background:#071c35;text-align:center">
            <img src="${posterUrl}" width="556" alt="Watch The Rich Janitor Story" style="display:block;width:100%;max-width:556px;height:auto;border:0">
          </a>
          <p style="margin:14px 0 0;text-align:center"><a href="${videoUrl}" style="color:#087a4c;font-size:18px;font-weight:800">Watch The Rich Janitor Story&nbsp; &#9654;</a></p>
        </td></tr>
        <tr><td style="padding:0 32px 30px">
          <p style="margin:0 0 20px;font-size:17px;line-height:1.6">When you are ready, you can see how CashTap AI brings guided resources and practical digital tools together in one place.</p>
          <table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr><td align="center" bgcolor="#16a565" style="border-radius:10px">
            <a href="${checkoutUrl}" style="display:block;padding:17px 22px;color:#ffffff;text-decoration:none;font-size:18px;font-weight:900">Explore CashTap AI</a>
          </td></tr></table>
          <p style="margin:20px 0 0;font-size:12px;line-height:1.5;color:#687586;text-align:center">This is educational information, not an income guarantee. Individual results vary based on experience, effort, and other factors.</p>
        </td></tr>
        <tr><td style="padding:20px 32px;background:#f7f9fb;border-top:1px solid #e3e8ee;text-align:center;font-size:12px;line-height:1.5;color:#687586">
          You received this email because you asked to hear from us.<br>
          <a href="${unsubscribe}" style="color:#526274;text-decoration:underline">Unsubscribe</a>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body></html>`;

  const text = `${textGreeting}

Some opportunities are easy to overlook because they show up in ordinary places.

The Rich Janitor Story follows a janitor who learned to look at everyday problems differently—and shows why having the right tools can make the next step clearer.

Watch The Rich Janitor Story:
${videoUrl}

Explore CashTap AI:
${checkoutUrl}

This is educational information, not an income guarantee. Individual results vary based on experience, effort, and other factors.

Unsubscribe: ${unsubscribeUrl}`;

  return { subject: RICH_JANITOR_CAMPAIGN.subject, html, text };
}
