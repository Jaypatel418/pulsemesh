const axios = require('axios');
const Endpoint = require('../models/Endpoint');
const PingResult = require('../models/PingResult');
const Incident = require('../models/Incident');
const User = require('../models/user');
const { sendAlert } = require('./mailer');
const {
  ssrfHttpAgent,
  ssrfHttpsAgent,
  ssrfBeforeRedirect,
} = require('../utils/ssrfFilter');

let io = null;
const setIO = (i) => {
  io = i;
};

const emitTo = (owner, event, payload) => {
  if (io && owner) {
    io.to('user:' + String(owner)).emit(event, payload);
  }
};

async function pingEndpoint(ep) {
  if (!ep || !ep.url) return;

  const start = Date.now();
  let status = 'up';
  const timeoutMs = 5000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs + 1000);

  try {
    await axios.get(ep.url, {
      timeout: timeoutMs,
      signal: controller.signal,
      httpAgent: ssrfHttpAgent,
      httpsAgent: ssrfHttpsAgent,
      maxRedirects: 3,
      beforeRedirect: ssrfBeforeRedirect,
      validateStatus: (s) => s >= 200 && s < 400,
      headers: {
        'User-Agent': 'PulseMesh-Monitor/1.0',
        'Accept': '*/*',
      },
    });
    status = 'up';
  } catch (err) {
    status = 'down';
    if (err.message && err.message.includes('SSRF blocked')) {
      console.warn(`[SSRF BLOCKED] ${ep.name} (${ep.url}): ${err.message}`);
    }
  } finally {
    clearTimeout(timer);
  }

  const latencyMs = Math.max(1, Date.now() - start);

  try {
    const ping = await PingResult.create({
      endpoint: ep._id,
      status,
      latencyMs,
    });

    const isProblem = status === 'down' || latencyMs > (ep.latencyThresholdMs || 1000);
    const open = await Incident.findOne({ endpoint: ep._id, resolvedAt: null });
    const user = ep.owner ? await User.findById(ep.owner).select('email').lean() : null;

    console.log(
      `[PING] ${ep.name} | ${status} | ${latencyMs}ms | problem=${isProblem} | openIncident=${!!open} | email=${user?.email || 'none'}`
    );

    if (isProblem && !open) {
      const reason =
        status === 'down'
          ? 'Endpoint is down'
          : `High latency: ${latencyMs}ms (limit ${ep.latencyThresholdMs}ms)`;
      const inc = await Incident.create({
        endpoint: ep._id,
        reason,
        startedAt: new Date(),
      });

      emitTo(ep.owner, 'incident-opened', {
        _id: inc._id,
        endpointId: String(ep._id),
        endpointName: ep.name,
        reason,
        startedAt: inc.startedAt,
        resolvedAt: null,
      });

      if (user?.email) {
        sendAlert(
          `🚨 PulseMesh Alert: ${ep.name}`,
          `${ep.name} (${ep.url})\n${reason}\nTime: ${new Date().toISOString()}`,
          user.email
        ).catch((e) => console.error('[MAIL ERROR]', e.message));
      }
    } else if (!isProblem && open) {
      open.resolvedAt = new Date();
      await open.save();

      emitTo(ep.owner, 'incident-resolved', {
        _id: open._id,
        endpointId: String(ep._id),
        endpointName: ep.name,
        reason: open.reason,
        startedAt: open.startedAt,
        resolvedAt: open.resolvedAt,
      });

      if (user?.email) {
        sendAlert(
          `✅ PulseMesh Recovered: ${ep.name}`,
          `${ep.name} (${ep.url}) is back to normal (${latencyMs}ms).`,
          user.email
        ).catch((e) => console.error('[MAIL ERROR]', e.message));
      }
    }

    emitTo(ep.owner, 'ping-result', {
      _id: ping._id,
      endpointId: String(ep._id),
      endpointName: ep.name,
      status,
      latencyMs,
      timestamp: ping.timestamp,
    });
  } catch (dbErr) {
    console.error(`[PING DB ERROR] ${ep.name}:`, dbErr.message);
  }
}

let running = false;
async function pingAllEndpoints() {
  if (running) return;
  running = true;
  try {
    const eps = await Endpoint.find({ owner: { $exists: true, $ne: null } });
    for (let i = 0; i < eps.length; i += 5) {
      await Promise.all(
        eps.slice(i, i + 5).map((e) =>
          pingEndpoint(e).catch((err) =>
            console.error('[PING ERROR]', e.name, err.message)
          )
        )
      );
    }
  } catch (err) {
    console.error('[PING ALL ERROR]', err.message);
  } finally {
    running = false;
  }
}

module.exports = { pingAllEndpoints, setIO, pingEndpoint };
