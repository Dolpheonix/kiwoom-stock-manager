const test = require('node:test');
const assert = require('node:assert/strict');
const T = require('../totp');

// RFC 6238 부록 B 테스트 벡터 (SHA-1, 비밀키 "12345678901234567890") 의 하위 6자리
const RFC_SECRET = T.base32Encode(Buffer.from('12345678901234567890'));
const RFC_VECTORS = [
  [59, '287082'],
  [1111111109, '081804'],
  [1111111111, '050471'],
  [1234567890, '005924'],
  [2000000000, '279037'],
];

test('Base32 인코딩/디코딩', () => {
  assert.equal(RFC_SECRET, 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
  assert.equal(T.base32Decode(RFC_SECRET).toString(), '12345678901234567890');
  // 공백·소문자·하이픈 허용 (사람이 옮겨 적은 키)
  assert.equal(T.base32Decode('gezd gnbv-gy3t qojq gezd gnbv gy3t qojq').toString(), '12345678901234567890');
  assert.throws(() => T.base32Decode('ABC1!'), /Base32/);
});

test('RFC 6238 테스트 벡터와 같은 번호를 만든다', () => {
  for (const [sec, code] of RFC_VECTORS) assert.equal(T.totp(RFC_SECRET, sec * 1000), code, `t=${sec}`);
});

test('generateSecret: 160비트(Base32 32자)', () => {
  const s = T.generateSecret();
  assert.match(s, /^[A-Z2-7]{32}$/);
  assert.equal(T.base32Decode(s).length, 20);
  assert.notEqual(T.generateSecret(), s);
});

test('verifyTotp: 앞뒤 30초까지만 허용하고 사용한 counter 를 돌려준다', () => {
  const s = T.generateSecret();
  const now = 1_800_000_000_000;
  const c = T.counterAt(now);
  assert.equal(T.verifyTotp(s, T.totp(s, now), { ms: now }), c);
  assert.equal(T.verifyTotp(s, T.totp(s, now - 30_000), { ms: now }), c - 1);
  assert.equal(T.verifyTotp(s, T.totp(s, now + 30_000), { ms: now }), c + 1);
  assert.equal(T.verifyTotp(s, T.totp(s, now - 90_000), { ms: now }), null);
  assert.equal(T.verifyTotp(s, T.totp(s, now + 90_000), { ms: now }), null);
});

test('verifyTotp: 형식이 틀린 입력은 null', () => {
  const s = T.generateSecret();
  for (const bad of ['', '12345', '1234567', 'abcdef', null, undefined]) assert.equal(T.verifyTotp(s, bad), null);
  assert.notEqual(T.verifyTotp(s, ` ${T.totp(s)} `), null); // 앞뒤 공백은 허용
});

test('otpauthUri: OTP 앱 등록 형식', () => {
  const uri = T.otpauthUri('ABCDEFGHIJKLMNOP');
  assert.match(uri, /^otpauth:\/\/totp\/KiwoomDashboard:stock-manager\?/);
  for (const part of ['secret=ABCDEFGHIJKLMNOP', 'issuer=KiwoomDashboard', 'algorithm=SHA1', 'digits=6', 'period=30']) assert.ok(uri.includes(part), part);
});
