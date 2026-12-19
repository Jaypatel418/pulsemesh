require('dotenv').config();
const assert = require('assert');
const http = require('http');
const mongoose = require('mongoose');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const { io: ClientIO } = require('socket.io-client');
const axios = require('axios');

const {
  isPrivateOrDisallowedIP,
  validateUrlSyntax,
  validateUrlForSSRF,
} = require('./utils/ssrfFilter');
const User = require('./models/user');
const Endpoint = require('./models/Endpoint');
const PingResult = require('./models/PingResult');
const Incident = require('./models/Incident');

const TEST_PORT = 5098;
process.env.PORT = TEST_PORT;
process.env.ALLOW_LOCAL_MONITORING = 'false';
const TEST_BASE = `http://127.0.0.1:${TEST_PORT}`;

let serverInstance;

async function runTests() {
  console.log('\n========================================');
  console.log('🧪 RUNNING PULSEMESH VERIFICATION SUITE');
  console.log('========================================\n');

  let passed = 0;
  let failed = 0;

  function test(name, fn) {
    try {
      fn();
      console.log(`  ✅ [PASS] ${name}`);
      passed++;
    } catch (err) {
      console.error(`  ❌ [FAIL] ${name}:`, err.message);
      failed++;
    }
  }

  async function asyncTest(name, fn) {
    try {
      await fn();
      console.log(`  ✅ [PASS] ${name}`);
      passed++;
    } catch (err) {
      console.error(`  ❌ [FAIL] ${name}:`, err.message);
      failed++;
    }
  }

  // ---------- 1. SSRF FILTER UNIT TESTS ----------
  console.log('--- 1. SSRF & IP FILTER TESTS ---');

  test('Blocks loopback IPv4 addresses (127.0.0.1, 127.0.0.2)', () => {
    assert.strictEqual(isPrivateOrDisallowedIP('127.0.0.1'), true);
    assert.strictEqual(isPrivateOrDisallowedIP('127.0.0.2'), true);
  });

  test('Blocks cloud metadata IP (169.254.169.254)', () => {
    assert.strictEqual(isPrivateOrDisallowedIP('169.254.169.254'), true);
  });

  test('Blocks RFC 1918 private IPv4 ranges (10.x, 172.16.x, 192.168.x)', () => {
    assert.strictEqual(isPrivateOrDisallowedIP('10.0.0.1'), true);
    assert.strictEqual(isPrivateOrDisallowedIP('172.16.0.1'), true);
    assert.strictEqual(isPrivateOrDisallowedIP('172.31.255.255'), true);
    assert.strictEqual(isPrivateOrDisallowedIP('192.168.1.1'), true);
  });

  test('Blocks broadcast, multicast and 0.0.0.0 IPv4', () => {
    assert.strictEqual(isPrivateOrDisallowedIP('0.0.0.0'), true);
    assert.strictEqual(isPrivateOrDisallowedIP('224.0.0.1'), true);
    assert.strictEqual(isPrivateOrDisallowedIP('255.255.255.255'), true);
  });

  test('Blocks loopback and private IPv6 addresses (::1, fe80::, fc00::)', () => {
    assert.strictEqual(isPrivateOrDisallowedIP('::1'), true);
    assert.strictEqual(isPrivateOrDisallowedIP('0:0:0:0:0:0:0:1'), true);
    assert.strictEqual(isPrivateOrDisallowedIP('fe80::1'), true);
    assert.strictEqual(isPrivateOrDisallowedIP('fc00::1'), true);
    assert.strictEqual(isPrivateOrDisallowedIP('::ffff:127.0.0.1'), true);
  });

  test('Allows legitimate public IP addresses (8.8.8.8, 1.1.1.1)', () => {
    assert.strictEqual(isPrivateOrDisallowedIP('8.8.8.8'), false);
    assert.strictEqual(isPrivateOrDisallowedIP('1.1.1.1'), false);
  });

  test('Rejects non-HTTP protocols (ftp, file, gopher)', () => {
    assert.throws(() => validateUrlSyntax('ftp://example.com'));
    assert.throws(() => validateUrlSyntax('file:///etc/passwd'));
    assert.throws(() => validateUrlSyntax('gopher://example.com'));
  });

  test('Rejects URLs with embedded credentials', () => {
    assert.throws(() => validateUrlSyntax('http://admin:secret@example.com'));
  });

  test('Rejects localhost and internal domain names', () => {
    assert.throws(() => validateUrlSyntax('http://localhost:5001'));
    assert.throws(() => validateUrlSyntax('http://app.localhost'));
    assert.throws(() => validateUrlSyntax('http://metadata.google.internal'));
  });

  await asyncTest('validateUrlForSSRF blocks 127.0.0.1 and private IPs asynchronously', async () => {
    await assert.rejects(
      async () => validateUrlForSSRF('http://127.0.0.1:8080'),
      /SSRF blocked/
    );
    await assert.rejects(
      async () => validateUrlForSSRF('http://169.254.169.254/latest/meta-data'),
      /SSRF blocked/
    );
  });

  // ---------- 2. BCRYPT & PASSWORD TESTS ----------
  console.log('\n--- 2. BCRYPT PASSWORD TESTS ---');

  await asyncTest('Bcrypt hashes and verifies password correctly', async () => {
    const raw = 'SecurePassword123!';
    const hash = await bcrypt.hash(raw, 10);
    assert.strictEqual(await bcrypt.compare(raw, hash), true);
    assert.strictEqual(await bcrypt.compare('WrongPassword', hash), false);
  });

  // ---------- 3. JWT AUTHENTICATION TESTS ----------
  console.log('\n--- 3. JWT TOKEN TESTS ---');

  test('JWT signs and verifies payload with expiration', () => {
    const secret = process.env.JWT_SECRET || 'test_secret';
    const token = jwt.sign({ id: 'user123', email: 'test@example.com' }, secret, { expiresIn: '1h' });
    const decoded = jwt.verify(token, secret);
    assert.strictEqual(decoded.id, 'user123');
    assert.strictEqual(decoded.email, 'test@example.com');
  });

  test('JWT rejects invalid signatures', () => {
    const secret = process.env.JWT_SECRET || 'test_secret';
    const token = jwt.sign({ id: 'user123' }, 'wrong_secret');
    assert.throws(() => jwt.verify(token, secret), /invalid signature/);
  });

  // ---------- 4. INTEGRATION TESTS (API + DB) ----------
  console.log('\n--- 4. API & DATABASE INTEGRATION TESTS ---');

  // Start the server for integration testing
  const { app, server } = require('./index');
  serverInstance = server;

  // Wait briefly for server and MongoDB connection
  await new Promise((r) => setTimeout(r, 1500));

  await asyncTest('GET /api/health returns status ok and database connection state', async () => {
    const res = await axios.get(`${TEST_BASE}/api/health`);
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.data.status, 'ok');
    assert.strictEqual(res.data.db, true);
  });

  const testEmail = `test_${Date.now()}@example.com`;
  const testPassword = 'Password123!';
  let authToken = '';

  await asyncTest('POST /api/register creates user and returns JWT', async () => {
    const res = await axios.post(`${TEST_BASE}/api/register`, {
      email: testEmail,
      password: testPassword,
    });
    assert.strictEqual(res.status, 201);
    assert.ok(res.data.token, 'Token must be present');
    assert.strictEqual(res.data.email, testEmail.toLowerCase());
    authToken = res.data.token;
  });

  await asyncTest('POST /api/register rejects duplicate email with 409', async () => {
    await assert.rejects(
      async () => axios.post(`${TEST_BASE}/api/register`, { email: testEmail, password: testPassword }),
      (err) => Boolean(err.response && err.response.status === 409)
    );
  });

  await asyncTest('POST /api/register validates password minimum length (< 8 chars)', async () => {
    await assert.rejects(
      async () => axios.post(`${TEST_BASE}/api/register`, { email: `other_${Date.now()}@example.com`, password: 'short' }),
      (err) => Boolean(err.response && err.response.status === 400)
    );
  });

  await asyncTest('POST /api/login authenticates user with valid credentials', async () => {
    const res = await axios.post(`${TEST_BASE}/api/login`, {
      email: testEmail,
      password: testPassword,
    });
    assert.strictEqual(res.status, 200);
    assert.ok(res.data.token);
  });

  await asyncTest('POST /api/login rejects wrong password with 401', async () => {
    await assert.rejects(
      async () => axios.post(`${TEST_BASE}/api/login`, { email: testEmail, password: 'WrongPassword999' }),
      (err) => Boolean(err.response && err.response.status === 401)
    );
  });

  await asyncTest('GET /api/endpoints rejects unauthenticated requests with 401', async () => {
    await assert.rejects(
      async () => axios.get(`${TEST_BASE}/api/endpoints`),
      (err) => Boolean(err.response && err.response.status === 401)
    );
  });

  await asyncTest('POST /api/endpoints blocks SSRF attempts (127.0.0.1)', async () => {
    await assert.rejects(
      async () =>
        axios.post(
          `${TEST_BASE}/api/endpoints`,
          { name: 'Internal Attack', url: 'http://127.0.0.1:5001/api/synthetic-test' },
          { headers: { Authorization: `Bearer ${authToken}` } }
        ),
      (err) => Boolean(err.response && err.response.status === 400 && /SSRF blocked/i.test(err.response.data.error))
    );
  });

  await asyncTest('POST /api/endpoints blocks SSRF attempts (169.254.169.254 metadata)', async () => {
    await assert.rejects(
      async () =>
        axios.post(
          `${TEST_BASE}/api/endpoints`,
          { name: 'Cloud Metadata', url: 'http://169.254.169.254/latest/meta-data/' },
          { headers: { Authorization: `Bearer ${authToken}` } }
        ),
      (err) => Boolean(err.response && err.response.status === 400 && /SSRF blocked/i.test(err.response.data.error))
    );
  });

  let createdEndpointId = '';
  await asyncTest('POST /api/endpoints allows public URLs and creates endpoint', async () => {
    const res = await axios.post(
      `${TEST_BASE}/api/endpoints`,
      { name: 'Example Public', url: 'https://example.com' },
      { headers: { Authorization: `Bearer ${authToken}` } }
    );
    assert.strictEqual(res.status, 201);
    assert.strictEqual(res.data.name, 'Example Public');
    createdEndpointId = res.data._id;
  });

  await asyncTest('GET /api/endpoints lists user endpoints', async () => {
    const res = await axios.get(`${TEST_BASE}/api/endpoints`, {
      headers: { Authorization: `Bearer ${authToken}` },
    });
    assert.strictEqual(res.status, 200);
    assert.ok(Array.isArray(res.data));
    assert.ok(res.data.some((e) => e._id === createdEndpointId));
  });

  await asyncTest('POST /api/synthetic-test/mode validates mode input', async () => {
    const res = await axios.post(
      `${TEST_BASE}/api/synthetic-test/mode`,
      { mode: 'slow' },
      { headers: { Authorization: `Bearer ${authToken}` } }
    );
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.data.mode, 'slow');

    await assert.rejects(
      async () =>
        axios.post(
          `${TEST_BASE}/api/synthetic-test/mode`,
          { mode: 'invalid_mode' },
          { headers: { Authorization: `Bearer ${authToken}` } }
        ),
      (err) => Boolean(err.response && err.response.status === 400)
    );
  });

  await asyncTest('DELETE /api/endpoints/:id deletes endpoint and associated metrics', async () => {
    const res = await axios.delete(`${TEST_BASE}/api/endpoints/${createdEndpointId}`, {
      headers: { Authorization: `Bearer ${authToken}` },
    });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.data.ok, true);

    // Verify deletion
    const listRes = await axios.get(`${TEST_BASE}/api/endpoints`, {
      headers: { Authorization: `Bearer ${authToken}` },
    });
    assert.ok(!listRes.data.some((e) => e._id === createdEndpointId));
  });

  await asyncTest('DELETE /api/endpoints/:id rejects invalid ObjectId format with 400', async () => {
    await assert.rejects(
      async () =>
        axios.delete(`${TEST_BASE}/api/endpoints/not-a-valid-id`, {
          headers: { Authorization: `Bearer ${authToken}` },
        }),
      (err) => Boolean(err.response && err.response.status === 400)
    );
  });

  // ---------- 5. SOCKET.IO AUTHENTICATION TESTS ----------
  console.log('\n--- 5. SOCKET.IO AUTHENTICATION TESTS ---');

  await asyncTest('Socket.IO rejects connections without JWT token', async () => {
    await new Promise((resolve, reject) => {
      const client = ClientIO(TEST_BASE, {
        auth: {},
        transports: ['websocket'],
        reconnection: false,
      });

      client.on('connect_error', (err) => {
        client.close();
        if (err.message === 'unauthorized') {
          resolve();
        } else {
          reject(new Error(`Expected 'unauthorized', got '${err.message}'`));
        }
      });

      client.on('connect', () => {
        client.close();
        reject(new Error('Socket connected without token when it should have failed'));
      });
    });
  });

  await asyncTest('Socket.IO connects successfully with valid JWT token', async () => {
    await new Promise((resolve, reject) => {
      const client = ClientIO(TEST_BASE, {
        auth: { token: authToken },
        transports: ['websocket'],
        reconnection: false,
      });

      client.on('connect', () => {
        client.close();
        resolve();
      });

      client.on('connect_error', (err) => {
        client.close();
        reject(new Error(`Failed to connect with valid token: ${err.message}`));
      });
    });
  });

  // ---------- CLEANUP ----------
  console.log('\n--- 6. CLEANING UP TEST DATA ---');
  try {
    await User.deleteOne({ email: testEmail.toLowerCase() });
    await Endpoint.deleteMany({ name: 'Example Public' });
    console.log('  🧹 Test user & test endpoints cleaned up.');
  } catch (cleanErr) {
    console.warn('  ⚠️ Cleanup warning:', cleanErr.message);
  }

  console.log('\n========================================');
  console.log(`RESULTS: ${passed} passed, ${failed} failed`);
  console.log('========================================\n');

  // Close server and disconnect mongoose
  if (serverInstance) {
    serverInstance.close();
  }
  await mongoose.disconnect();

  if (failed > 0) {
    process.exit(1);
  } else {
    process.exit(0);
  }
}

runTests().catch((err) => {
  console.error('Test runner fatal error:', err);
  process.exit(1);
});
