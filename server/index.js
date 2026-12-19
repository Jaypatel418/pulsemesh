require('dotenv').config();
const express = require('express');
const cors = require('cors');
const mongoose = require('mongoose');
const cron = require('node-cron');
const http = require('http');
const path = require('path');
const fs = require('fs');
const { Server } = require('socket.io');
const helmet = require('helmet');
const Joi = require('joi');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');

const Endpoint = require('./models/Endpoint');
const User = require('./models/user');
const PingResult = require('./models/PingResult');
const Incident = require('./models/Incident');
const { pingAllEndpoints, setIO } = require('./services/pingService');
const { validateUrlForSSRF } = require('./utils/ssrfFilter');

const PORT = process.env.PORT || 5001;
const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) {
  console.error('CRITICAL: JWT_SECRET environment variable is missing.');
  process.exit(1);
}

// Parse allowed client origins
const rawClientUrl = process.env.CLIENT_URL;
const allowedOrigins = rawClientUrl
  ? rawClientUrl.split(',').map((s) => s.trim().replace(/\/+$/, '')).filter(Boolean)
  : ['http://localhost:5173', 'http://localhost:3000', 'http://127.0.0.1:5173'];

const corsOptions = {
  origin: (origin, callback) => {
    // Allow non-browser requests (curl, server-to-server, mobile)
    if (!origin) return callback(null, true);
    if (rawClientUrl === '*' || allowedOrigins.includes('*') || allowedOrigins.includes(origin)) {
      return callback(null, true);
    }
    // In non-production, permit localhost origins dynamically
    if (process.env.NODE_ENV !== 'production' && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) {
      return callback(null, true);
    }
    return callback(null, false);
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
};

const app = express();

// Security middleware
app.use(cors(corsOptions));
app.use(
  helmet({
    crossOriginResourcePolicy: { policy: 'cross-origin' },
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        connectSrc: [
          "'self'",
          'ws:',
          'wss:',
          ...(rawClientUrl === '*' ? ['*'] : allowedOrigins),
        ],
        scriptSrc: ["'self'", "'unsafe-inline'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", 'data:', 'https:'],
        upgradeInsecureRequests: process.env.NODE_ENV === 'production' ? [] : null,
      },
    },
  })
);
app.use(express.json({ limit: '100kb' }));

// Validation schemas
const authSchema = Joi.object({
  email: Joi.string().email().max(120).trim().lowercase().required().messages({
    'string.email': 'A valid email is required',
    'string.empty': 'Email cannot be empty',
    'any.required': 'Email is required',
  }),
  password: Joi.string().min(8).max(72).required().messages({
    'string.min': 'Password must be at least 8 characters',
    'string.max': 'Password cannot exceed 72 characters',
    'string.empty': 'Password cannot be empty',
    'any.required': 'Password is required',
  }),
});

const endpointSchema = Joi.object({
  name: Joi.string().trim().min(1).max(100).required().messages({
    'string.empty': 'Website name cannot be empty',
    'string.max': 'Website name cannot exceed 100 characters',
    'any.required': 'Website name is required',
  }),
  url: Joi.string().uri({ scheme: ['http', 'https'] }).trim().required().messages({
    'string.uri': 'A valid HTTP or HTTPS URL is required',
    'string.empty': 'URL cannot be empty',
    'any.required': 'URL is required',
  }),
  intervalSeconds: Joi.number().integer().min(5).max(3600).default(30),
  latencyThresholdMs: Joi.number().integer().min(50).max(60000).default(1000),
});

const modeSchema = Joi.object({
  mode: Joi.string().valid('normal', 'slow', 'down').required().messages({
    'any.only': 'Mode must be one of: normal, slow, down',
    'any.required': 'Mode is required',
  }),
});

// JWT sign helper
const signToken = (u) =>
  jwt.sign(
    { id: String(u._id), email: u.email },
    JWT_SECRET,
    { expiresIn: '24h' }
  );

// Authentication middleware
function requireAuth(req, res, next) {
  const authHeader = req.headers.authorization;
  if (!authHeader) {
    return res.status(401).json({ error: 'Authorization header required' });
  }

  const parts = authHeader.split(/\s+/);
  if (parts.length !== 2 || parts[0].toLowerCase() !== 'bearer') {
    return res.status(401).json({ error: 'Format must be: Bearer <token>' });
  }

  const token = parts[1];
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    if (!decoded || !decoded.id) {
      return res.status(401).json({ error: 'Invalid token payload' });
    }
    req.user = decoded;
    next();
  } catch (err) {
    if (err.name === 'TokenExpiredError') {
      return res.status(401).json({ error: 'Token expired', code: 'TOKEN_EXPIRED' });
    }
    return res.status(401).json({ error: 'Unauthorized: Invalid token' });
  }
}

// Health check
app.get('/', (req, res) => res.send('<h2>PulseMesh API is running</h2>'));
app.get('/api/health', (req, res) => {
  const dbConnected = mongoose.connection.readyState === 1;
  res.status(dbConnected ? 200 : 503).json({
    status: dbConnected ? 'ok' : 'degraded',
    db: dbConnected,
    uptime: Math.floor(process.uptime()),
  });
});

// ---------- Auth ----------
app.post('/api/register', async (req, res, next) => {
  try {
    const { error, value } = authSchema.validate(req.body, { stripUnknown: true });
    if (error) return res.status(400).json({ error: error.details[0].message });

    const normalizedEmail = value.email.toLowerCase().trim();
    const existing = await User.findOne({ email: normalizedEmail });
    if (existing) {
      return res.status(409).json({ error: 'Email already registered' });
    }

    const passwordHash = await bcrypt.hash(value.password, 10);
    const user = await User.create({
      email: normalizedEmail,
      passwordHash,
    });

    res.status(201).json({
      token: signToken(user),
      email: user.email,
    });
  } catch (err) {
    if (err.code === 11000) {
      return res.status(409).json({ error: 'Email already registered' });
    }
    next(err);
  }
});

app.post('/api/login', async (req, res, next) => {
  try {
    const { error, value } = authSchema.validate(req.body, { stripUnknown: true });
    if (error) return res.status(400).json({ error: error.details[0].message });

    const normalizedEmail = value.email.toLowerCase().trim();
    const user = await User.findOne({ email: normalizedEmail });
    if (!user) {
      return res.status(401).json({ error: 'Invalid email or password' });
    }

    const match = await bcrypt.compare(value.password, user.passwordHash);
    if (!match) {
      return res.status(401).json({ error: 'Invalid email or password' });
    }

    res.json({
      token: signToken(user),
      email: user.email,
    });
  } catch (err) {
    next(err);
  }
});

// ---------- Endpoints (per user) ----------
app.get('/api/endpoints', requireAuth, async (req, res, next) => {
  try {
    const endpoints = await Endpoint.find({ owner: req.user.id }).sort({ createdAt: -1 });
    res.json(endpoints);
  } catch (err) {
    next(err);
  }
});

app.post('/api/endpoints', requireAuth, async (req, res, next) => {
  try {
    const { error, value } = endpointSchema.validate(req.body, { stripUnknown: true });
    if (error) return res.status(400).json({ error: error.details[0].message });

    // Validate URL against SSRF attacks (private IPs, IPv6, localhost, metadata, DNS rebinding)
    try {
      await validateUrlForSSRF(value.url);
    } catch (ssrfErr) {
      return res.status(400).json({ error: ssrfErr.message });
    }

    const count = await Endpoint.countDocuments({ owner: req.user.id });
    if (count >= 10) {
      return res.status(400).json({ error: 'Limit of 10 websites per user' });
    }

    const endpoint = await Endpoint.create({
      ...value,
      owner: req.user.id,
    });

    res.status(201).json(endpoint);
  } catch (err) {
    next(err);
  }
});

app.delete('/api/endpoints/:id', requireAuth, async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ error: 'Invalid endpoint ID format' });
    }

    const ep = await Endpoint.findOneAndDelete({ _id: id, owner: req.user.id });
    if (!ep) {
      return res.status(404).json({ error: 'Endpoint not found' });
    }

    await Promise.all([
      PingResult.deleteMany({ endpoint: ep._id }),
      Incident.deleteMany({ endpoint: ep._id }),
    ]);

    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// ---------- History ----------
async function nameMap(userId) {
  const eps = await Endpoint.find({ owner: userId }).select('name').lean();
  return {
    ids: eps.map((e) => e._id),
    names: Object.fromEntries(eps.map((e) => [String(e._id), e.name])),
  };
}

app.get('/api/pings', requireAuth, async (req, res, next) => {
  try {
    const { ids, names } = await nameMap(req.user.id);
    const rows = await PingResult.find({ endpoint: { $in: ids } })
      .sort({ timestamp: -1 })
      .limit(100)
      .lean();

    res.json(
      rows.map((r) => ({
        _id: r._id,
        endpointId: String(r.endpoint),
        endpointName: names[String(r.endpoint)] || 'Unknown',
        status: r.status,
        latencyMs: r.latencyMs,
        timestamp: r.timestamp,
      }))
    );
  } catch (err) {
    next(err);
  }
});

app.get('/api/incidents', requireAuth, async (req, res, next) => {
  try {
    const { ids, names } = await nameMap(req.user.id);
    const rows = await Incident.find({ endpoint: { $in: ids } })
      .sort({ startedAt: -1 })
      .limit(50)
      .lean();

    res.json(
      rows.map((r) => ({
        _id: r._id,
        endpointId: String(r.endpoint),
        endpointName: names[String(r.endpoint)] || 'Unknown',
        reason: r.reason,
        startedAt: r.startedAt,
        resolvedAt: r.resolvedAt,
      }))
    );
  } catch (err) {
    next(err);
  }
});

// ---------- Synthetic test target (for live demo) ----------
let syntheticMode = 'normal';
app.get('/api/synthetic-test', async (req, res) => {
  if (syntheticMode === 'down') return res.status(503).json({ mode: 'down' });
  if (syntheticMode === 'slow') await new Promise((r) => setTimeout(r, 3000));
  res.json({ ok: true, mode: syntheticMode });
});

app.post('/api/synthetic-test/mode', requireAuth, (req, res) => {
  const { error, value } = modeSchema.validate(req.body, { stripUnknown: true });
  if (error) return res.status(400).json({ error: error.details[0].message });

  syntheticMode = value.mode;
  res.json({ mode: syntheticMode });
});

// Static frontend serving if dist exists
const dist = path.join(__dirname, '../client/dist');
if (fs.existsSync(dist)) {
  app.use(express.static(dist));
  app.use((req, res, next) => {
    if (req.method === 'GET' && !req.path.startsWith('/api') && !req.path.startsWith('/socket.io')) {
      return res.sendFile(path.join(dist, 'index.html'));
    }
    next();
  });
}

// 404 handler for API routes
app.use('/api', (req, res) => {
  res.status(404).json({ error: 'API route not found' });
});

// Centralized error handler
app.use((err, req, res, next) => {
  console.error('[API ERROR]', err);
  if (res.headersSent) return next(err);
  res.status(err.status || 500).json({
    error: process.env.NODE_ENV === 'production'
      ? (err.status ? err.message : 'Internal Server Error')
      : (err.message || 'Internal Server Error'),
  });
});

// ---------- Server + Socket.IO ----------
const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: corsOptions.origin,
    methods: ['GET', 'POST'],
    credentials: true,
  },
});

io.use((socket, next) => {
  try {
    const rawToken =
      socket.handshake.auth?.token ||
      socket.handshake.query?.token ||
      socket.handshake.headers?.authorization;

    if (!rawToken) {
      return next(new Error('unauthorized'));
    }

    const token =
      typeof rawToken === 'string' && rawToken.toLowerCase().startsWith('bearer ')
        ? rawToken.slice(7).trim()
        : rawToken;

    const decoded = jwt.verify(token, JWT_SECRET);
    if (!decoded || !decoded.id) {
      return next(new Error('unauthorized'));
    }

    socket.userId = String(decoded.id);
    next();
  } catch {
    next(new Error('unauthorized'));
  }
});

io.on('connection', (socket) => {
  if (socket.userId) {
    socket.join('user:' + socket.userId);
  }
});

setIO(io);

// MongoDB connection
if (!process.env.MONGO_URI) {
  console.error('CRITICAL: MONGO_URI is not set in environment.');
} else {
  mongoose
    .connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 5000 })
    .then(() => console.log('MongoDB connected'))
    .catch((e) => console.error('Mongo connection error:', e.message));
}

// Background ping scheduler (every 30 seconds)
cron.schedule('*/30 * * * * *', () => pingAllEndpoints());

server.listen(PORT, () => console.log(`Server on ${PORT}`));

module.exports = { app, server };
