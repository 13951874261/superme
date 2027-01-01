const dns = require('dns').promises;
const net = require('net');
const { URL } = require('url');

class InvalidUrlError extends Error {
  constructor(message = 'Web fetch failed: invalid URL or restricted network address') {
    super(message);
    this.name = 'InvalidUrlError';
    this.code = 'INVALID_URL';
    this.statusCode = 400;
  }
}

function isPrivateIpv4(ip) {
  const parts = String(ip).split('.');
  if (parts.length !== 4) return true;
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b, c] = nums;
  if (a === 0) return true;                            // 0.0.0.0/8
  if (a === 10) return true;                           // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true;   // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true;                          // 127.0.0.0/8
  if (a === 169 && b === 254) return true;             // 169.254.0.0/16 (link-local / metadata)
  if (a === 172 && b >= 16 && b <= 31) return true;    // 172.16.0.0/12
  if (a === 192 && b === 0 && c === 0) return true;    // 192.0.0.0/24
  if (a === 192 && b === 168) return true;             // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true;// 198.18.0.0/15
  if (a >= 224) return true;                           // multicast & reserved (224.0.0.0/4, 240.0.0.0/4)
  return false;
}

function parseMappedIpv4(normalizedIpv6) {
  const dotted = normalizedIpv6.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (dotted) return dotted[1];

  const hex = normalizedIpv6.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (hex) {
    const hi = parseInt(hex[1], 16);
    const lo = parseInt(hex[2], 16);
    return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
  }

  return null;
}

function isPrivateOrReservedIp(ip) {
  if (!ip || typeof ip !== 'string') return true;
  const cleaned = ip.trim().toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
  const version = net.isIP(cleaned);
  if (version === 4) return isPrivateIpv4(cleaned);
  if (version !== 6) return true;

  if (cleaned === '::' || cleaned === '::1') return true;
  if (cleaned === '0:0:0:0:0:0:0:0' || cleaned === '0:0:0:0:0:0:0:1') return true;

  const mappedIpv4 = parseMappedIpv4(cleaned);
  if (mappedIpv4) return isPrivateIpv4(mappedIpv4);

  const firstGroup = cleaned.split(':')[0] || '0';
  if (/^fc[0-9a-f]{2}$|^fd[0-9a-f]{2}$/.test(firstGroup)) return true; // fc00::/7
  if (/^fe[89ab][0-9a-f]$/.test(firstGroup)) return true;               // fe80::/10
  if (/^ff[0-9a-f]{2}$/.test(firstGroup)) return true;                  // ff00::/8

  return false;
}

/**
 * 校验 URL 是否合法且不属于私有、回环、CGNAT 或保留网络 (SSRF 防御)
 * @param {string} urlString
 * @param {{ lookup?: typeof dns.lookup }} [deps]
 * @returns {Promise<boolean>}
 */
async function validateUrl(urlString, deps = {}) {
  try {
    const parsedUrl = new URL(urlString);
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      return false;
    }

    const hostname = parsedUrl.hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
    if (!hostname) return false;

    if (
      hostname === 'localhost'
      || hostname.endsWith('.localhost')
      || hostname === 'metadata.google.internal'
      || hostname === 'metadata'
    ) {
      return false;
    }

    if (net.isIP(hostname) !== 0) {
      return !isPrivateOrReservedIp(hostname);
    }

    const lookup = deps.lookup || dns.lookup;
    const records = await lookup(hostname, { all: true, verbatim: true });
    const list = Array.isArray(records) ? records : (records ? [records] : []);
    if (list.length === 0) return false;

    for (const record of list) {
      if (!record || !record.address || isPrivateOrReservedIp(record.address)) {
        return false;
      }
    }

    return true;
  } catch (e) {
    return false;
  }
}

module.exports = { InvalidUrlError, isPrivateOrReservedIp, validateUrl };
