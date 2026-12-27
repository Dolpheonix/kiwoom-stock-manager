// TOTP (RFC 6238) — Google Authenticator 등 OTP 앱과 호환. 외부 패키지 없이 구현.
// SHA-1, 6자리, 30초 주기 (OTP 앱 기본값)

const crypto = require('crypto');

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const STEP = 30;
const DIGITS = 6;

function base32Encode(buf) {
  let bits = 0, value = 0, out = '';
  for (const byte of buf) {
    value = (value << 8) | byte; bits += 8;
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

function base32Decode(str) {
  const s = String(str || '').toUpperCase().replace(/[\s=-]/g, '');
  let bits = 0, value = 0;
  const out = [];
  for (const ch of s) {
    const i = B32.indexOf(ch);
    if (i < 0) throw new Error('OTP 비밀키 형식이 올바르지 않습니다 (Base32).');
    value = (value << 5) | i; bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(out);
}

// 160비트 비밀키 (Base32 32자)
const generateSecret = () => base32Encode(crypto.randomBytes(20));

function hotp(key, counter) {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac('sha1', key).update(msg).digest();
  const off = h[h.length - 1] & 15;
  const bin = ((h[off] & 0x7f) << 24) | (h[off + 1] << 16) | (h[off + 2] << 8) | h[off + 3];
  return String(bin % 10 ** DIGITS).padStart(DIGITS, '0');
}

const counterAt = (ms = Date.now()) => Math.floor(ms / 1000 / STEP);
const totp = (secret, ms = Date.now()) => hotp(base32Decode(secret), counterAt(ms));

// 맞으면 사용한 counter, 틀리면 null. 시계 차이를 감안해 앞뒤 window 개 주기까지 허용
function verifyTotp(secret, code, { window = 1, ms = Date.now() } = {}) {
  const c = String(code || '').replace(/\s/g, '');
  if (!/^\d{6}$/.test(c)) return null;
  const key = base32Decode(secret);
  const now = counterAt(ms);
  for (let d = -window; d <= window; d++) {
    const expect = hotp(key, now + d);
    if (crypto.timingSafeEqual(Buffer.from(expect), Buffer.from(c))) return now + d;
  }
  return null;
}

// OTP 앱 등록용 주소 (QR 코드로 만들거나 앱에 직접 입력)
const otpauthUri = (secret, { issuer = 'KiwoomDashboard', account = 'stock-manager' } = {}) =>
  `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(account)}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=${DIGITS}&period=${STEP}`;

module.exports = { generateSecret, base32Encode, base32Decode, hotp, totp, verifyTotp, otpauthUri, counterAt };
