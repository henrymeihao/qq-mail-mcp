export function normalizeIpKey(rawIp) {
  const trimmed = String(rawIp ?? '').trim().replace(/^\[|\]$/g, '').split('%')[0].toLowerCase();
  if (!trimmed) return 'unknown';
  if (!trimmed.includes(':')) return trimmed;
  let addr = trimmed;
  const lastColon = addr.lastIndexOf(':');
  const tail = addr.slice(lastColon + 1);
  if (tail.includes('.')) {
    const octets = tail.split('.').map(n => Number(n));
    if (octets.length !== 4 || octets.some(o => !Number.isInteger(o) || o < 0 || o > 255)) {
      return trimmed;
    }
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    addr = addr.slice(0, lastColon + 1) + hi + ':' + lo;
  }
  const halves = addr.split('::');
  if (halves.length > 2) return trimmed;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && missing !== 0) return trimmed;
  if (halves.length === 2 && missing < 0) return trimmed;
  const full = [...left, ...Array(Math.max(0, missing)).fill('0'), ...right];
  if (full.length !== 8 || full.some(h => !/^[0-9a-f]{1,4}$/.test(h))) return trimmed;
  if (full[0] === '0' && full[1] === '0' && full[2] === '0' && full[3] === '0' && full[4] === '0' && full[5] === 'ffff') {
    const a = parseInt(full[6], 16);
    const b = parseInt(full[7], 16);
    return `${(a >> 8) & 255}.${a & 255}.${(b >> 8) & 255}.${b & 255}`;
  }
  return full.slice(0, 4).map(h => h.padStart(4, '0')).join(':') + '::/64';
}

export function rateLimitIpKey(request) {
  return normalizeIpKey(request.headers.get('CF-Connecting-IP'));
}
