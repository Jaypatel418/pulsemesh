require('dotenv').config();
const { sendAlert } = require('./services/mailer');

const targetEmail = process.env.ALERT_EMAIL_TO;
if (!targetEmail) {
  console.log('ALERT_EMAIL_TO is not set in environment.');
  process.exit(0);
}

console.log('Resend key set:', !!process.env.RESEND_API_KEY);
sendAlert('PulseMesh test', 'Hello from PulseMesh', targetEmail)
  .then(() => console.log('Test email dispatched'))
  .catch((e) => console.error('Test email failed:', e.message));
