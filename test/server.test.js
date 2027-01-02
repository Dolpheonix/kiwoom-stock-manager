// 서버 통합 테스트: 실제 server.js 를 띄우고 HTTP 로 확인한다.
// 키움 API 는 test/helpers/fake-kiwoom.js 가 가짜로 대신하므로 실제 계좌·주문·토큰에 영향이 없다.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const T = require('../totp');

const ROOT = path.join(__dirname, '..');
const OTP = T.generateSecret();
const PIN = '246810';
const AUTH = { Authorization: 'Basic ' + Buffer.from('admin:test-password-1234').toString('base64') };

// 서버 하나 띄우기. 개발 PC 의 .env 가 섞이지 않도록 관련 값을 모두 명시한다
async function startServer(extraEnv = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'server-test-'));
  const port = 40000 + Math.floor(Math.random() * 10000);
  const log = path.join(dir, 'kiwoom.jsonl');
  const env = {
    ...process.env,
    PORT: String(port), HOST: '127.0.0.1', TRUST_PROXY: '',
    KIWOOM_APP_KEY: 'test-app-key', KIWOOM_SECRET_KEY: 'test-secret', KIWOOM_MODE: 'real',
    DASHBOARD_USER: 'admin', DASHBOARD_PASSWORD: 'test-password-1234',
    ORDER_ENABLED: '1', ORDER_OTP_SECRET: OTP, ORDER_PIN: PIN, ORDER_MAX_KRW: '1000000', ORDER_DAILY_MAX_KRW: '3000000',
    DATA_DIR: dir, FAKE_KIWOOM_LOG: log,
    CHAT_PROVIDER: '', DEEPSEEK_API_KEY: '', OPENAI_API_KEY: '', CHAT_BASE_URL: '', CHAT_MODEL: '', TAVILY_API_KEY: '', BRAVE_API_KEY: '', SEC_CONTACT: '',
    ...extraEnv,
  };
  const child = spawn(process.execPath, ['-r', path.join(__dirname, 'helpers', 'fake-kiwoom.js'), 'server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('서버 시작 시간 초과\n' + out)), 10_000);
    child.stdout.on('data', () => { if (out.includes('대시보드')) { clearTimeout(timer); resolve(); } });
    child.on('exit', (code) => { clearTimeout(timer); reject(new Error(`서버 종료 (${code})\n${out}`)); });
  });
  const base = `http://127.0.0.1:${port}`;
  return {
    child, dir, base,
    output: () => out,
    kiwoomCalls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : []),
    get: (p, headers = AUTH) => fetch(base + p, { headers }),
    post: (p, body, headers = {}) => fetch(base + p, { method: 'POST', headers: { ...AUTH, 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) }),
    stop: () => { child.removeAllListeners('exit'); child.kill(); },
  };
}

test('서버 통합', async (t) => {
  const s = await startServer();
  t.after(() => s.stop());

  await t.test('로그인: 비밀번호 없으면 401, 틀리면 401, 맞으면 200', async () => {
    assert.equal((await s.get('/', {})).status, 401);
    assert.equal((await s.get('/', { Authorization: 'Basic ' + Buffer.from('admin:wrong').toString('base64') })).status, 401);
    const r = await s.get('/');
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('x-frame-options'), 'DENY');
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  });

  await t.test('정적 파일: 경로 조작 차단', async () => {
    const r = await s.get('/..%2f..%2fserver.js');
    assert.notEqual(r.status, 200);
  });

  await t.test('계좌 조회: 가짜 키움 응답을 해석', async () => {
    const p = await (await s.get('/api/portfolio')).json();
    assert.equal(p.domestic.holdings[0].code, '005930');
    assert.equal(p.domestic.holdings[0].curPrice, 100000);
    assert.equal(p.domestic.deposit.orderable, 500000);
    assert.equal(p.us.settlement.sellFxRate, 1400);
  });

  await t.test('장 상태 API', async () => {
    const m = await (await s.get('/api/market')).json();
    assert.ok(m.krx.label && m.us.label);
  });

  await t.test('주문: 요청 검증 (다른 출처 403, JSON 아님 415)', async () => {
    assert.equal((await s.post('/api/order/preview', {}, { Origin: 'https://evil.example' })).status, 403);
    const r = await fetch(s.base + '/api/order/preview', { method: 'POST', headers: { ...AUTH, 'Content-Type': 'text/plain' }, body: '{}' });
    assert.equal(r.status, 415);
  });

  await t.test('주문: preview → OTP 로 place → 체결 상태 → 정정 → 취소', async () => {
    const st = await (await s.get('/api/order/status')).json();
    assert.equal(st.enabled, true);
    assert.equal(st.auth, 'otp');

    const p = await s.post('/api/order/preview', { market: 'dom', side: 'buy', priceType: 'limit', code: '005930', qty: 2, price: 99000 });
    assert.equal(p.status, 200);
    const pv = await p.json();
    assert.equal(pv.order.amountKrw, 198000);

    assert.equal((await s.post('/api/order/place', { token: pv.token, code: PIN })).status, 401); // OTP 모드에서 PIN 거부
    const placed = await (await s.post('/api/order/place', { token: pv.token, code: T.totp(OTP), memo: { tag: '실적', why: '이익 증가' } })).json();
    assert.equal(placed.ok, true);
    assert.equal(placed.memo.why, '이익 증가');

    // 체결 상태: 가짜 키움 미체결 조회에 잡힘
    const today = await (await s.get('/api/order/today?fresh=1')).json();
    assert.equal(today.items[0].ordNo, placed.ordNo);
    assert.equal(today.items[0].status.label, '미체결');
    assert.equal(today.items[0].status.remainQty, 2);
    assert.deepEqual(today.others, []);

    // 정정 (OTP) → 새 주문번호
    await new Promise((r) => setTimeout(r, 0));
    const md = await s.post('/api/order/modify', { ordNo: placed.ordNo, price: 98000, code: T.totp(OTP, Date.now() + 30_000) });
    const mj = await md.json();
    assert.equal(md.status, 200, mj.error);
    const after = await (await s.get('/api/order/today?fresh=1')).json();
    assert.deepEqual([after.items[0].currentOrdNo, after.items[0].price, after.items[0].status.label], [mj.ordNo, 98000, '미체결']);

    assert.equal(after.items[0].memo.tag, '실적'); // 정정해서 주문번호가 바뀌어도 메모가 따라옴

    const c = await s.post('/api/order/cancel', { ordNo: placed.ordNo, code: PIN });
    assert.equal(c.status, 200);

    const sent = s.kiwoomCalls().filter((x) => /ordr/.test(x.path));
    assert.deepEqual(sent.map((x) => [x.apiId, x.body]), [
      ['kt10000', { dmst_stex_tp: 'KRX', stk_cd: '005930', ord_qty: '2', ord_uv: '99000', trde_tp: '0', cond_uv: '' }],
      ['kt10002', { dmst_stex_tp: 'KRX', orig_ord_no: placed.ordNo, stk_cd: '005930', mdfy_qty: '0', mdfy_uv: '98000', mdfy_cond_uv: '' }],
      ['kt10003', { dmst_stex_tp: 'KRX', orig_ord_no: mj.ordNo, stk_cd: '005930', cncl_qty: '0' }],
    ]);
    assert.ok(fs.readFileSync(path.join(s.dir, 'orders.jsonl'), 'utf8').includes('"ip":"127.0.0.1"'));
  });

  await t.test('메모: 취소 표시, 덧붙이기, 직접 쓰기, 요청 검증', async () => {
    const list = async () => (await (await s.get('/api/memos?market=dom&code=005930')).json()).items;
    const [m] = await list();
    assert.deepEqual([m.why, m.cancelled, m.price, m.qty], ['이익 증가', true, 99000, 2]);
    assert.equal((await s.post('/api/memos', { market: 'dom', ordNo: m.ordNo, memo: { why: '다시' } })).status, 409);
    assert.equal((await s.post('/api/memos', { market: 'dom', ordNo: '9999999', memo: { why: 'x' } })).status, 404);
    assert.equal((await s.post('/api/memos/note', { id: m.id, text: '취소함' })).status, 200);
    assert.equal((await (await s.post('/api/memos/edit', { id: m.id, memo: { why: '고침' } })).json()).why, '고침');
    // 지난 주문에 나중에 메모 달기
    const ts = new Date(Date.now() - 3 * 86400_000).toISOString();
    fs.appendFileSync(path.join(s.dir, 'orders.jsonl'), JSON.stringify({ ts, type: 'order', mode: 'real', ok: true, ordNo: m.ordNo, market: 'dom', side: 'buy', priceType: 'limit', code: '000660', name: 'SK하이닉스', qty: 1, price: 50000 }) + '\n');
    const past = async () => (await (await s.get('/api/order/past')).json()).items.filter((x) => x.market === 'dom');
    assert.deepEqual((await past()).map((x) => [x.code, x.memo, x.ip]), [['000660', null, undefined]]); // 번호가 같아도 오늘 주문의 메모가 붙지 않음
    assert.equal((await s.post('/api/memos', { market: 'dom', ordNo: m.ordNo, orderTs: ts, memo: { why: '나중에 씀' } })).status, 200);
    assert.equal((await past())[0].memo.why, '나중에 씀');
    assert.equal((await s.post('/api/memos', { market: 'dom', code: '005930', side: 'sell', memo: { tag: '손절' } })).status, 200);
    assert.deepEqual((await list()).map((x) => [x.side, x.notes.length]), [['sell', 0], ['buy', 1]]);
    assert.equal((await s.post('/api/memos', {}, { Origin: 'https://evil.example' })).status, 403);
    assert.equal((await s.post('/api/memos', null)).status, 400);
  });

  await t.test('매매 일지: 판 거래와 영웅문 지난 주문에 메모', async () => {
    const trades = async (q = '') => (await s.get('/api/journal/trades' + q)).json();
    const [tr] = (await trades()).items;
    assert.deepEqual([tr.code, tr.pl, tr.orders.length, tr.sellMemos.length], ['SPCX', 101.3, 1, 0]);
    const { ordNo, orderDate } = tr.orders[0];
    assert.equal((await s.post('/api/memos', { market: 'us', ordNo, orderDate, memo: { tag: '목표 도달', lesson: '기준대로 팔았다' } })).status, 200);
    assert.equal((await trades()).items[0].sellMemos[0].lesson, '기준대로 팔았다');
    const us = (await (await s.get('/api/order/past')).json()).items.filter((x) => x.market === 'us');
    assert.deepEqual(us.map((x) => [x.side, x.channel, x.memo?.tag]), [['sell', '영웅문S#', '목표 도달'], ['buy', '영웅문S#', undefined]]);
    assert.deepEqual((await trades('?page=1')).items, []);
    assert.equal((await (await s.get('/api/journal/holdings')).json()).items[0].code, '005930');
    const review = await (await s.get('/api/journal/review')).json();
    assert.equal(review.total, 1);
    assert.equal(review.byReason[0].pl.us, 101.3);
    assert.equal((await s.post('/api/journal/trades', {})).status, 405);
  });

  await t.test('기본 지표: 일반·적자·값 없음 구분, 다시 부르면 기억한 값', async () => {
    const get = async (code) => (await s.get(`/api/fundamentals?market=dom&code=${code}`)).json();
    assert.deepEqual(await get('005930'), { per: 26.89, pbr: 2.76, roe: 10.9, eps: 6564, bps: 63997 });
    assert.deepEqual(await get('011170'), { per: null, pbr: 0.21, roe: -15.1, eps: -47624, bps: 298452 });
    assert.deepEqual(await get('005935'), { per: null, pbr: null, roe: null, eps: null, bps: null });
    await get('005930');
    assert.equal(s.kiwoomCalls().filter((x) => x.apiId === 'ka10001' && x.body.stk_cd === '005930').length, 1);
    const us = await (await s.get('/api/fundamentals?market=us&code=NVDA')).json(); // 연락처가 없으면 SEC 에 묻지 않고 안내만
    assert.match(us.note, /SEC_CONTACT/);
    assert.equal(s.kiwoomCalls().filter((x) => x.apiId === 'sec').length, 0);
    // 주문·자동매매가 쓰는 시세 조회에는 지표 조회를 얹지 않음
    const before = s.kiwoomCalls().filter((x) => x.apiId === 'ka10001').length;
    assert.equal((await s.get('/api/quote?market=dom&code=000660')).status, 200);
    assert.equal(s.kiwoomCalls().filter((x) => x.apiId === 'ka10001').length, before);
  });

  await t.test('챗봇: 키가 없으면 꺼짐 안내(503)', async () => {
    const st = await (await s.get('/api/chat')).json();
    assert.equal(st.enabled, false);
    assert.equal((await s.post('/api/chat', { messages: [{ role: 'user', content: 'hi' }] })).status, 503);
  });

  // 마지막: 차단하면 이후 키움 조회가 막힘
  await t.test('긴급 차단: 인증 → 토큰 폐기 → 이후 키움 API 423', async () => {
    assert.equal((await s.post('/api/lockdown', { code: '000000' })).status, 401);
    const r = await (await s.post('/api/lockdown', { code: PIN })).json();
    assert.equal(r.locked, true);
    assert.equal(r.revoked, true);
    const revoke = s.kiwoomCalls().find((x) => x.path === '/oauth2/revoke');
    assert.equal(revoke.apiId, 'au10002');
    assert.equal(revoke.body.token, 'fake-token-1234');
    assert.deepEqual(Object.keys(revoke.body).sort(), ['appkey', 'secretkey', 'token']);

    assert.equal((await s.get('/api/portfolio')).status, 423);
    assert.equal((await s.post('/api/chat', { messages: [{ role: 'user', content: 'hi' }] })).status, 423);
    assert.equal((await s.get('/api/order/status')).status, 200);
    assert.equal((await s.get('/')).status, 200);
    assert.ok(fs.readFileSync(path.join(s.dir, 'security.jsonl'), 'utf8').includes('"type":"lockdown"'));
  });
});

test('비밀번호 없이 외부 주소로는 시작하지 않음', async () => {
  await assert.rejects(startServer({ HOST: '0.0.0.0', DASHBOARD_PASSWORD: '' }), /DASHBOARD_PASSWORD/);
  await assert.rejects(startServer({ DASHBOARD_PASSWORD: 'short' }), /12자 이상/);
});

// Windows 는 SIGTERM 을 프로세스에 전달하지 못하고 바로 종료시키므로 Linux/macOS(CI)에서만 확인
test('종료(SIGTERM) 시 접근 토큰 폐기', { skip: process.platform === 'win32' && 'Windows 는 신호 전달 불가' }, async () => {
  const s = await startServer();
  assert.equal((await s.get('/api/portfolio')).status, 200); // 토큰 발급
  s.child.removeAllListeners('exit'); // 시작 대기용 리스너 제거
  const exited = new Promise((r) => s.child.once('exit', r));
  s.child.kill('SIGTERM');
  await exited;
  assert.ok(s.kiwoomCalls().some((x) => x.path === '/oauth2/revoke' && x.body.token === 'fake-token-1234'), s.output());
  assert.match(s.output(), /접근 토큰을 폐기했습니다/);
});

test('미국 기본 지표: SEC_CONTACT 가 있으면 SEC 공시로 계산', async (t) => {
  const s = await startServer({ SEC_CONTACT: 'tester@example.com' });
  t.after(() => s.stop());
  const d = await (await s.get('/api/fundamentals?market=us&code=NVDA')).json();
  assert.deepEqual([d.per, d.pbr, d.roe, d.eps, d.bps, d.basis], [20, 4, 20, 5, 25, 'FY']); // 주가 $100, 시총 1억 달러
  const calls = s.kiwoomCalls().filter((x) => x.apiId === 'sec');
  assert.deepEqual(calls.map((x) => x.path), ['/files/company_tickers.json', '/api/xbrl/companyfacts/CIK0001045810.json']);
  assert.ok(calls.every((x) => x.agent === 'stock-manager tester@example.com'));
  assert.match((await (await s.get('/api/fundamentals?market=us&code=ZZZZ')).json()).note, /목록에 없는/);
  assert.doesNotMatch(s.output(), /tester@example/); // 연락처를 로그에 남기지 않음
});
