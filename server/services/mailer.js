const { Resend } = require('resend');

const apiKey = process.env.RESEND_API_KEY;
const resend = apiKey ? new Resend(apiKey) : null;
const fromEmail = process.env.RESEND_FROM_EMAIL || 'PulseMesh Alerts <onboarding@resend.dev>';
const fallbackTo = process.env.ALERT_EMAIL_TO;

async function sendAlert(subject, text, to) {
  if (!resend || !to) {
    console.log('[MAIL] Skipped | key set:', !!resend, '| to:', to);
    return;
  }

  // Resend Free Tier restriction:
  // When sending from 'onboarding@resend.dev', Resend only allows sending to the account owner email.
  // In sandbox/testing mode, route to ALERT_EMAIL_TO to prevent 403 errors and ensure you receive the alert.
  let recipient = to;
  let emailText = text;
  if (fromEmail.includes('onboarding@resend.dev') && fallbackTo && to.toLowerCase() !== fallbackTo.toLowerCase()) {
    console.log(`[MAIL NOTE] Resend sandbox mode: rerouting alert from ${to} to verified owner ${fallbackTo}`);
    recipient = fallbackTo;
    emailText = `[Test Alert for ${to}]\n\n${text}`;
  }

  try {
    const { error } = await resend.emails.send({
      from: fromEmail,
      to: recipient,
      subject,
      text: emailText,
    });
    if (error) {
      console.warn('[MAIL] Failed:', error.message);
    } else {
      console.log(`[MAIL] Sent to ${recipient} (target: ${to})`);
    }
  } catch (e) {
    console.warn('[MAIL] Exception:', e.message);
  }
}

module.exports = { sendAlert };
