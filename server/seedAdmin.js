require('dotenv').config();
const mongoose = require('mongoose');
const bcrypt = require('bcrypt');
const Admin = require('./models/admin');

async function seed() {
  if (!process.env.MONGO_URI) {
    console.error('MONGO_URI is missing');
    process.exit(1);
  }

  await mongoose.connect(process.env.MONGO_URI);

  const username = process.env.ADMIN_USER || 'admin';
  const plainPassword = process.env.ADMIN_PASSWORD;

  if (!plainPassword) {
    console.warn('ADMIN_PASSWORD not set in environment. Skipping seed or set ADMIN_PASSWORD.');
    process.exit(0);
  }

  const passwordHash = await bcrypt.hash(plainPassword, 10);

  await Admin.deleteMany({ username });
  await Admin.create({ username, passwordHash });

  console.log(`Admin user configured: ${username}`);
  await mongoose.disconnect();
  process.exit(0);
}

seed().catch((err) => {
  console.error('Seed error:', err.message);
  process.exit(1);
});
