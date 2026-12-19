const dns = require('dns');
const net = require('net');
const http = require('http');
const https = require('https');

/**
 * Parses IPv4 address into a 32-bit unsigned integer.
 */
function ipv4ToInt(ip) {
  return ip.split('.').reduce((acc, octet) => ((acc << 8) + parseInt(octet, 10)) >>> 0, 0);
}

/**
 * Checks if a given 32-bit integer falls within a CIDR range.
 */
function inCidr(ipInt, cidrIp, prefixLen) {
  const cidrInt = ipv4ToInt(cidrIp);
  const mask = prefixLen === 0 ? 0 : (~0 << (32 - prefixLen)) >>> 0;
  return (ipInt & mask) === (cidrInt & mask);
}

// Disallowed IPv4 CIDR blocks (RFC 1918, RFC 3927, Loopback, Cloud Metadata, Multicast, Reserved)
const DISALLOWED_IPV4_CIDRS = [
  { cidr: '0.0.0.0', prefix: 8 },       // "This host on this network"
  { cidr: '10.0.0.0', prefix: 8 },      // Private-use (RFC 1918)
  { cidr: '100.64.0.0', prefix: 10 },   // Shared Address Space / CGNAT (RFC 6598)
  { cidr: '127.0.0.0', prefix: 8 },     // Loopback
  { cidr: '169.254.0.0', prefix: 16 },  // Link-Local / Cloud Metadata (AWS, GCP, Azure, DigitalOcean)
  { cidr: '172.16.0.0', prefix: 12 },   // Private-use (RFC 1918)
  { cidr: '192.0.0.0', prefix: 24 },    // IETF Protocol Assignments
  { cidr: '192.0.2.0', prefix: 24 },    // TEST-NET-1
  { cidr: '192.88.99.0', prefix: 24 },  // 6to4 Relay Anycast
  { cidr: '192.168.0.0', prefix: 16 },  // Private-use (RFC 1918)
  { cidr: '198.18.0.0', prefix: 15 },   // Benchmarking
  { cidr: '198.51.100.0', prefix: 24 }, // TEST-NET-2
  { cidr: '203.0.113.0', prefix: 24 },  // TEST-NET-3
  { cidr: '224.0.0.0', prefix: 4 },     // Multicast
  { cidr: '240.0.0.0', prefix: 4 },     // Reserved for future use
  { cidr: '255.255.255.255', prefix: 32 }, // Broadcast
];

// Disallowed hostnames (common internal / metadata names)
const DISALLOWED_HOSTNAMES = [
  'localhost',
  'metadata.google.internal',
  'metadata.internal',
  'instance-data',
];

/**
 * Checks if an IPv4 address is in a private, loopback, or reserved range.
 */
function isPrivateIPv4(ip) {
  // Normalize dotted-decimal
  const parts = ip.split('.');
  if (parts.length !== 4) return true;
  for (const part of parts) {
    const num = parseInt(part, 10);
    if (isNaN(num) || num < 0 || num > 255) return true;
  }
  const ipInt = ipv4ToInt(ip);
  return DISALLOWED_IPV4_CIDRS.some(({ cidr, prefix }) => inCidr(ipInt, cidr, prefix));
}

/**
 * Checks if an IPv6 address is in a private, loopback, or reserved range.
 */
function isPrivateIPv6(ip) {
  const normalized = ip.toLowerCase();

  // IPv4-mapped IPv6 (::ffff:192.0.2.128 or ::ffff:c000:0280)
  if (normalized.startsWith('::ffff:')) {
    const rest = normalized.slice(7);
    if (net.isIPv4(rest)) {
      return isPrivateIPv4(rest);
    }
  }

  // Loopback (::1)
  if (normalized === '::1' || normalized === '0:0:0:0:0:0:0:1') return true;

  // Unspecified (::)
  if (normalized === '::' || normalized === '0:0:0:0:0:0:0:0') return true;

  // Unique Local Address (fc00::/7 -> fc00... to fdff...)
  if (/^f[cd][0-9a-f]{2}:/i.test(normalized)) return true;

  // Link-Local (fe80::/10 -> fe80... to febf...)
  if (/^fe[89ab][0-9a-f]:/i.test(normalized)) return true;

  // Multicast (ff00::/8)
  if (/^ff[0-9a-f]{2}:/i.test(normalized)) return true;

  // Discard prefix (100::/64)
  if (normalized.startsWith('100:')) return true;

  // Documentation (2001:db8::/32)
  if (normalized.startsWith('2001:db8:')) return true;

  return false;
}

/**
 * Determines whether an IP (v4 or v6) is private or disallowed.
 */
function isPrivateOrDisallowedIP(ip) {
  if (net.isIPv4(ip)) return isPrivateIPv4(ip);
  if (net.isIPv6(ip)) return isPrivateIPv6(ip);
  return true; // Unknown IP family: block for safety
}

/**
 * Validates a URL synchronously (syntax, scheme, port, disallowed hostname).
 * Throws an Error if invalid or unsafe.
 */
function validateUrlSyntax(urlString) {
  let parsed;
  try {
    parsed = new URL(urlString);
  } catch {
    throw new Error('Invalid URL format');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Only HTTP and HTTPS protocols are allowed');
  }

  if (!parsed.hostname) {
    throw new Error('URL hostname is required');
  }

  // Strip or reject userinfo (http://user:pass@host) to prevent credentials smuggling
  if (parsed.username || parsed.password) {
    throw new Error('URLs with embedded credentials are not allowed');
  }

  const hostname = parsed.hostname.toLowerCase();

  // Check disallowed hostnames
  if (
    DISALLOWED_HOSTNAMES.includes(hostname) ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal') ||
    hostname.endsWith('.lan')
  ) {
    if (process.env.ALLOW_LOCAL_MONITORING !== 'true') {
      throw new Error(`SSRF blocked: Disallowed hostname (${hostname})`);
    }
  }

  // Check if hostname is directly an IP literal
  if (net.isIP(hostname)) {
    if (process.env.ALLOW_LOCAL_MONITORING !== 'true' && isPrivateOrDisallowedIP(hostname)) {
      throw new Error(`SSRF blocked: Private or disallowed IP address (${hostname})`);
    }
  }

  return parsed;
}

/**
 * Resolves a hostname via DNS and verifies all resolved IP addresses.
 * Throws an Error if any IP is private or disallowed.
 */
async function validateUrlForSSRF(urlString) {
  const parsed = validateUrlSyntax(urlString);
  const hostname = parsed.hostname.toLowerCase();

  // If local monitoring is explicitly permitted (e.g. in development), bypass IP checks
  if (process.env.ALLOW_LOCAL_MONITORING === 'true') {
    return parsed;
  }

  // If already an IP address, we verified it in validateUrlSyntax
  if (net.isIP(hostname)) {
    return parsed;
  }

  // Perform DNS resolution for both IPv4 and IPv6
  let addresses;
  try {
    addresses = await dns.promises.lookup(hostname, { all: true, verbatim: true });
  } catch (err) {
    throw new Error(`SSRF blocked: Unable to resolve hostname ${hostname} (${err.code || err.message})`);
  }

  if (!addresses || addresses.length === 0) {
    throw new Error(`SSRF blocked: No DNS records found for ${hostname}`);
  }

  for (const record of addresses) {
    if (isPrivateOrDisallowedIP(record.address)) {
      throw new Error(`SSRF blocked: Hostname ${hostname} resolves to disallowed IP (${record.address})`);
    }
  }

  return parsed;
}

/**
 * Custom DNS lookup function for Node http/https Agents.
 * Prevents DNS Rebinding attacks by re-verifying resolved addresses at connection time.
 */
function ssrfSafeLookup(hostname, options, callback) {
  if (typeof options === 'function') {
    callback = options;
    options = {};
  }

  // If local monitoring is explicitly permitted, fall back to default lookup
  if (process.env.ALLOW_LOCAL_MONITORING === 'true') {
    return dns.lookup(hostname, options, callback);
  }

  // If hostname is directly an IP address
  if (net.isIP(hostname)) {
    if (isPrivateOrDisallowedIP(hostname)) {
      return callback(new Error(`SSRF blocked: Connection to disallowed IP (${hostname}) rejected`));
    }
    return dns.lookup(hostname, options, callback);
  }

  // Check disallowed hostnames
  const lowerHost = hostname.toLowerCase();
  if (
    DISALLOWED_HOSTNAMES.includes(lowerHost) ||
    lowerHost.endsWith('.localhost') ||
    lowerHost.endsWith('.local') ||
    lowerHost.endsWith('.internal')
  ) {
    return callback(new Error(`SSRF blocked: Connection to disallowed host (${hostname}) rejected`));
  }

  dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err);
    if (!addresses || addresses.length === 0) {
      return callback(new Error(`SSRF blocked: No DNS records found for ${hostname}`));
    }

    for (const record of addresses) {
      const ip = typeof record === 'string' ? record : record.address;
      if (isPrivateOrDisallowedIP(ip)) {
        return callback(new Error(`SSRF blocked (DNS Rebinding): ${hostname} resolved to disallowed IP (${ip})`));
      }
    }

    if (options && options.all) {
      return callback(null, addresses);
    }

    const first = addresses[0];
    const ip = typeof first === 'string' ? first : first.address;
    const family = typeof first === 'string' ? (net.isIPv6(first) ? 6 : 4) : first.family;
    return callback(null, ip, family);
  });
}

// Reusable HTTP and HTTPS agents with ssrfSafeLookup
const ssrfHttpAgent = new http.Agent({
  keepAlive: false,
  lookup: ssrfSafeLookup,
});

const ssrfHttpsAgent = new https.Agent({
  keepAlive: false,
  lookup: ssrfSafeLookup,
});

/**
 * Axios beforeRedirect handler to prevent redirect-based SSRF bypasses.
 */
function ssrfBeforeRedirect(options, responseDetails) {
  const protocol = options.protocol || 'http:';
  const hostname = options.hostname || options.host;
  const path = options.path || '/';
  const redirectUrl = `${protocol}//${hostname}${path}`;

  // Validate the redirect target syntax and host
  validateUrlSyntax(redirectUrl);
}

module.exports = {
  isPrivateOrDisallowedIP,
  validateUrlSyntax,
  validateUrlForSSRF,
  ssrfSafeLookup,
  ssrfHttpAgent,
  ssrfHttpsAgent,
  ssrfBeforeRedirect,
};

