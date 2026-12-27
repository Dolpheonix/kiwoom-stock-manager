#!/usr/bin/env node
// 주문용 OTP 등록 도우미
//
//   node scripts/otp-setup.js          새 비밀키 만들기 (OTP 앱에 등록하고 .env 에 넣음)
//   node scripts/otp-setup.js check    .env 의 ORDER_OTP_SECRET 과 OTP 앱 번호가 맞는지 확인
//
// 비밀키는 이 터미널에만 출력된다. 웹 화면에는 절대 보여주지 않는다.

const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { generateSecret, verifyTotp, otpauthUri } = require('../totp');

function readEnvSecret() {
  const file = path.join(__dirname, '..', '.env');
  if (!fs.existsSync(file)) return process.env.ORDER_OTP_SECRET || '';
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*ORDER_OTP_SECRET\s*=\s*(.*?)\s*$/);
    if (m && !line.trim().startsWith('#')) return m[1].replace(/^["']|["']$/g, '');
  }
  return process.env.ORDER_OTP_SECRET || '';
}

async function check() {
  const secret = readEnvSecret();
  if (!secret) { console.error('.env 에 ORDER_OTP_SECRET 이 없습니다. 먼저 `node scripts/otp-setup.js` 로 만드세요.'); process.exit(1); }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const code = await new Promise((r) => rl.question('OTP 앱에 표시된 6자리 번호: ', r));
  rl.close();
  let ok = false;
  try { ok = verifyTotp(secret, code) !== null; } catch (e) { console.error(e.message); process.exit(1); }
  console.log(ok ? '✔ 맞습니다. 서버를 재시작하면 주문에 OTP 를 씁니다.' : '✘ 틀립니다. 앱에 등록한 키와 .env 의 값이 같은지, 휴대폰 시간이 자동 설정인지 확인하세요.');
  process.exit(ok ? 0 : 1);
}

function create() {
  const secret = generateSecret();
  const grouped = secret.match(/.{1,4}/g).join(' ');
  console.log(`
주문용 OTP 비밀키를 만들었습니다.

1) OTP 앱(Google Authenticator 등)에서 "설정 키 입력"을 고르고 아래처럼 입력하세요.
     계정 이름 : 키움 대시보드 (아무 이름이나)
     키        : ${grouped}
     키 유형   : 시간 기준

   QR 코드로 등록하려면 아래 주소를 QR 코드로 만들어 찍어도 됩니다.
     ${otpauthUri(secret)}

2) 서버의 .env 에 아래 줄을 추가하세요.
     ORDER_OTP_SECRET=${secret}

3) 확인:  node scripts/otp-setup.js check
4) 재시작: sudo systemctl restart stock-manager

※ 이 키가 있으면 누구나 OTP 번호를 만들 수 있습니다. 채팅/메신저로 보내지 말고,
  등록이 끝나면 이 터미널 화면을 지우세요(clear). 휴대폰을 잃어버리면 이 명령으로 새로 만들면 됩니다.
`);
}

if (process.argv[2] === 'check') check(); else create();
