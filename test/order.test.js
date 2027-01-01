// OrderService 단위 테스트. 키움 호출은 모두 가짜(fake callTr)라 실제 주문은 나가지 않는다.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { OrderService } = require('../order');
const T = require('../totp');

const OTP = T.generateSecret();
const PIN = '246810';

const portfolio = () => ({
  domestic: { holdings: [{ code: '005930', qty: 5, sellableQty: 3 }], deposit: { orderable: 1_000_000 } },
  us: { summary: { fxRate: 1400 }, holdings: [{ code: 'SPCX', qty: 9, sellableQty: 9 }], deposit: { usdOrderable: 1000 } },
});

// opts.env 로 설정을 덮어쓰고, opts.fail(apiId, body) 가 문자열을 돌려주면 그 메시지로 키움 거절을 흉내 냄
function makeService(opts = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'order-test-'));
  const calls = [];
  let n = 0;
  const svc = new OrderService({
    mode: 'real',
    env: { DATA_DIR: dataDir, ORDER_ENABLED: '1', ORDER_MAX_KRW: '1000000', ORDER_DAILY_MAX_KRW: '3000000', ORDER_OTP_SECRET: OTP, ORDER_PIN: PIN, ...opts.env },
    callTr: async (endpoint, apiId, body) => {
      if (opts.broker && ['ka10075', 'ka10076', 'ust21510'].includes(apiId)) return opts.broker(apiId, body); // 체결 조회
      calls.push({ endpoint, apiId, body });
      const msg = opts.fail?.(apiId, body);
      if (msg) { const e = new Error(`${apiId} 조회 실패 (HTTP 200): ${msg}`); e.returnCode = 20; e.returnMsg = msg; throw e; }
      n++;
      return { ord_no: String(n).padStart(7, '0'), return_msg: '정상적으로 처리되었습니다' };
    },
    getQuote: async (market) => (market === 'us' ? { name: '스페이스X', curPrice: 150, exchange: 'NY' } : { name: '삼성전자', curPrice: 100_000 }),
    getPortfolio: async () => portfolio(),
    findUsExchange: async () => 'ND',
    getMarketStatus: opts.marketStatus,
  });
  return { svc, calls, dataDir };
}

const domBuy = (over = {}) => ({ market: 'dom', side: 'buy', priceType: 'limit', code: '005930', qty: 1, price: 100_000, ...over });
const otp = () => T.totp(OTP);
async function rejects(promise, status, re) {
  await assert.rejects(promise, (e) => { assert.equal(e.status, status, e.message); if (re) assert.match(e.message, re); return true; });
}

// ---------- 설정 ----------
test('설정: 기본 꺼짐, 인증 수단이 없거나 잘못되면 켜지지 않음', () => {
  assert.equal(makeService({ env: { ORDER_ENABLED: '' } }).svc.enabled, false);
  assert.match(makeService({ env: { ORDER_OTP_SECRET: '', ORDER_PIN: '' } }).svc.reason, /ORDER_OTP_SECRET 또는 ORDER_PIN/);
  assert.match(makeService({ env: { ORDER_OTP_SECRET: '!!!' } }).svc.reason, /형식이 올바르지 않습니다/);
  assert.match(makeService({ env: { ORDER_OTP_SECRET: '', ORDER_PIN: '12' } }).svc.reason, /6자리 이상/);
  assert.match(makeService({ env: { ORDER_MAX_KRW: '5000000' } }).svc.reason, /ORDER_MAX_KRW/);
  const { svc } = makeService();
  assert.equal(svc.enabled, true);
  assert.deepEqual([svc.status().auth, svc.status().cancelAuth], ['otp', ['otp', 'pin']]);
  const pinOnly = makeService({ env: { ORDER_OTP_SECRET: '' } }).svc;
  assert.deepEqual([pinOnly.status().auth, pinOnly.status().cancelAuth], ['pin', ['pin']]);
});

test('꺼져 있으면 모든 주문 API 가 403', async () => {
  const { svc } = makeService({ env: { ORDER_ENABLED: '' } });
  await rejects(svc.preview(domBuy()), 403);
  await rejects(svc.place({ token: 'x', code: otp() }), 403);
  await rejects(svc.cancel({ ordNo: '1', code: PIN }), 403);
});

test('지난 주문: 날짜별로 묶어 최신순, 실패·다른 모드·오늘 주문 제외', () => {
  const { svc } = makeService();
  const at = (days, h = 0) => new Date(Date.now() - days * 86400_000 + h * 60_000).toISOString();
  const row = (ts, over = {}) => svc.log({ ts, type: 'order', mode: 'real', ok: true, market: 'dom', code: '005930', side: 'buy', priceType: 'limit', qty: 1, price: 100, ordNo: '1', ...over });
  row(at(5)); // 같은 번호 '1' 이 다른 날 다시 쓰임
  row(at(3)); row(at(3, 1), { type: 'modify', origOrdNo: '1', ordNo: '2', price: 90 }); row(at(3, 2), { type: 'cancel', origOrdNo: '2', ordNo: '3' });
  row(at(2), { ok: false, ordNo: undefined }); row(at(2), { mode: 'mock' }); row(at(0));
  const list = svc.pastOrders();
  assert.deepEqual(list.map((x) => [x.ordNo, x.price, x.cancelled]), [['1', 90, true], ['1', 100, false]]);
  assert.ok(list[0].ts > list[1].ts);
  assert.equal(svc.pastOrders(1).length, 1);
});

// ---------- 입력 검증 ----------
test('입력 검증', async () => {
  const { svc } = makeService();
  await rejects(svc.preview(domBuy({ qty: 1.5 })), 400, /정수/);
  await rejects(svc.preview(domBuy({ qty: 0 })), 400, /정수/);
  await rejects(svc.preview(domBuy({ price: 100_000.5 })), 400, /원 단위/);
  await rejects(svc.preview(domBuy({ price: 0 })), 400, /가격/);
  await rejects(svc.preview(domBuy({ code: '5930' })), 400, /종목코드/);
  await rejects(svc.preview(domBuy({ side: 'short' })), 400, /주문 정보/);
  await rejects(svc.preview({ market: 'us', side: 'buy', priceType: 'limit', code: 'SPCX', qty: 1, price: 1.23456 }), 400, /넷째 자리/);
  await svc.preview({ market: 'us', side: 'buy', priceType: 'limit', code: 'SPCX', qty: 1, price: 1.2345 }); // 넷째 자리까지는 허용
});

// ---------- 한도와 보유 수량 ----------
test('1회 한도와 미국 주문의 환율 환산', async () => {
  const { svc } = makeService();
  await rejects(svc.preview(domBuy({ qty: 11 })), 400, /1회 주문 한도/); // 110만 원
  const p = await svc.preview({ market: 'us', side: 'buy', priceType: 'limit', code: 'SPCX', qty: 2, price: 150 });
  assert.equal(p.order.amount, 300);
  assert.equal(p.order.amountKrw, 420_000); // 300 * 1400
  await rejects(svc.preview({ market: 'us', side: 'buy', priceType: 'limit', code: 'SPCX', qty: 5, price: 150 }), 400, /1회 주문 한도/); // 105만 원
});

test('하루 누적 한도: 접수된 주문 금액이 쌓이고 취소해도 되돌리지 않음', async () => {
  const { svc } = makeService();
  for (let i = 0; i < 3; i++) {
    const p = await svc.preview(domBuy({ qty: 9 })); // 90만 원
    svc.lastOtpCounter = 0; // 같은 30초 안에 여러 번 주문하는 테스트라 재사용 방지를 초기화
    await svc.place({ token: p.token, code: otp() });
  }
  assert.equal(svc.usedTodayKrw(), 2_700_000);
  await rejects(svc.preview(domBuy({ qty: 4 })), 400, /오늘 주문 한도/); // +40만 원 → 310만 원
  svc.lastOtpCounter = 0;
  await svc.cancel({ ordNo: svc.todayOrders()[0].ordNo, code: PIN });
  assert.equal(svc.usedTodayKrw(), 2_700_000);
});

test('매도: 미보유·매도가능 수량 초과는 거부', async () => {
  const { svc } = makeService();
  await rejects(svc.preview({ market: 'us', side: 'sell', priceType: 'market', code: 'NVDA', qty: 1 }), 400, /보유하지 않은/);
  await rejects(svc.preview({ market: 'dom', side: 'sell', priceType: 'market', code: '005930', qty: 4 }), 400, /매도 가능 수량\(3주\)/);
  await svc.preview({ market: 'dom', side: 'sell', priceType: 'market', code: '005930', qty: 3 });
});

test('경고: 수수료 포함 시 주문가능금액 근접, 시장가, 현재가와 10% 이상 차이', async () => {
  const { svc } = makeService();
  const a = await svc.preview(domBuy({ qty: 10 })); // 정확히 100만 원 = 주문가능 100만 원 → 수수료 더하면 넘음
  assert.ok(a.warnings.some((w) => /수수료/.test(w)));
  const b = await svc.preview(domBuy({ priceType: 'market', price: undefined }));
  assert.ok(b.warnings.some((w) => /시장가/.test(w)));
  const c = await svc.preview(domBuy({ price: 89_000 }));
  assert.ok(c.warnings.some((w) => /-11\.0%/.test(w)));
});

// ---------- 확인 토큰과 인증 ----------
test('확인 토큰: 1회용이고 60초 뒤 만료', async () => {
  const { svc, calls } = makeService();
  const p = await svc.preview(domBuy());
  await svc.place({ token: p.token, code: otp() });
  svc.lastOtpCounter = 0;
  await rejects(svc.place({ token: p.token, code: otp() }), 400, /확인 시간이 지났습니다/);
  const q = await svc.preview(domBuy());
  svc.pending.get(q.token).expires = Date.now() - 1;
  svc.lastOtpCounter = 0;
  await rejects(svc.place({ token: q.token, code: otp() }), 400, /확인 시간이 지났습니다/);
  assert.equal(calls.length, 1);
});

test('OTP 모드: 주문은 OTP 만, PIN 은 거부. 틀려도 토큰은 유지되어 다시 입력 가능', async () => {
  const { svc, calls } = makeService();
  const p = await svc.preview(domBuy());
  await rejects(svc.place({ token: p.token, code: PIN }), 401, /OTP 번호가 틀렸습니다/);
  await rejects(svc.place({ token: p.token, code: T.totp(OTP, Date.now() - 90_000) }), 401);
  const r = await svc.place({ token: p.token, code: otp() });
  assert.equal(r.ok, true);
  assert.equal(calls.length, 1);
});

test('OTP 재사용 방지: 같은 번호는 다시 못 쓰고, 재시작해도 유지', async () => {
  const { svc, dataDir } = makeService();
  const code = otp();
  await svc.place({ token: (await svc.preview(domBuy())).token, code });
  await rejects(svc.place({ token: (await svc.preview(domBuy())).token, code }), 409, /이미 사용한 OTP/);
  // 같은 DATA_DIR 로 새로 만든 서비스(=서버 재시작)도 막아야 함
  const again = new OrderService({ ...svc.d, env: { DATA_DIR: dataDir, ORDER_ENABLED: '1', ORDER_OTP_SECRET: OTP, ORDER_PIN: PIN } });
  await rejects(again.place({ token: (await again.preview(domBuy())).token, code }), 409);
});

test('PIN 모드(OTP 미설정): PIN 으로 주문', async () => {
  const { svc } = makeService({ env: { ORDER_OTP_SECRET: '' } });
  const r = await svc.place({ token: (await svc.preview(domBuy())).token, code: PIN });
  assert.equal(r.ok, true);
  await rejects(svc.place({ token: (await svc.preview(domBuy())).token, code: '000000' }), 401, /PIN이 틀렸습니다/);
});

test('인증 5번 실패하면 30분 잠금 (맞는 번호도 거부)', async () => {
  const { svc } = makeService();
  const p = await svc.preview(domBuy());
  for (let i = 0; i < 4; i++) await rejects(svc.place({ token: p.token, code: '000000' }), 401);
  await rejects(svc.place({ token: p.token, code: '000000' }), 423, /30분/);
  await rejects(svc.place({ token: p.token, code: otp() }), 423);
  assert.ok(svc.status().locked > 0);
});

// ---------- 키움 요청 형식 ----------
test('키움 주문 요청 형식 (국내/미국, 지정가/시장가)', async () => {
  const { svc, calls } = makeService();
  const place = async (o) => { svc.lastOtpCounter = 0; return svc.place({ token: (await svc.preview(o)).token, code: otp() }); };
  await place(domBuy());
  await place({ market: 'dom', side: 'sell', priceType: 'market', code: '005930', qty: 2 });
  await place({ market: 'us', side: 'buy', priceType: 'market', code: 'SPCX', qty: 1 });
  await place({ market: 'us', side: 'sell', priceType: 'limit', code: 'SPCX', qty: 1, price: 160.25 });
  assert.deepEqual(calls.map((c) => [c.endpoint, c.apiId, c.body]), [
    ['/api/dostk/ordr', 'kt10000', { dmst_stex_tp: 'KRX', stk_cd: '005930', ord_qty: '1', ord_uv: '100000', trde_tp: '0', cond_uv: '' }],
    ['/api/dostk/ordr', 'kt10001', { dmst_stex_tp: 'KRX', stk_cd: '005930', ord_qty: '2', ord_uv: '', trde_tp: '3', cond_uv: '' }],
    ['/api/us/ordr', 'ust20000', { stex_tp: 'NY', stk_cd: 'SPCX', ord_qty: '1', ord_uv: '', trde_tp: '03' }],
    ['/api/us/ordr', 'ust20001', { stex_tp: 'NY', stk_cd: 'SPCX', ord_qty: '1', ord_uv: '160.25', trde_tp: '00', stop_pric: '' }],
  ]);
});

// ---------- 취소 ----------
test('취소: 이 앱의 오늘 주문만, 한 번만, OTP 또는 PIN', async () => {
  const { svc, calls } = makeService();
  await svc.place({ token: (await svc.preview(domBuy())).token, code: otp() });
  svc.lastOtpCounter = 0;
  await svc.place({ token: (await svc.preview({ market: 'us', side: 'buy', priceType: 'limit', code: 'SPCX', qty: 1, price: 150 })).token, code: otp() });
  const [us, dom] = svc.todayOrders();
  await rejects(svc.cancel({ ordNo: '9999999', code: PIN }), 400, /오늘 낸 주문만/);
  await svc.cancel({ ordNo: dom.ordNo, code: PIN });
  await rejects(svc.cancel({ ordNo: dom.ordNo, code: PIN }), 400, /이미 취소/);
  svc.lastOtpCounter = 0;
  await svc.cancel({ ordNo: us.ordNo, code: otp() });
  assert.deepEqual(calls.slice(2).map((c) => [c.apiId, c.body]), [
    ['kt10003', { dmst_stex_tp: 'KRX', orig_ord_no: dom.ordNo, stk_cd: '005930', cncl_qty: '0' }],
    ['ust20003', { orig_ord_no: us.ordNo, stex_tp: 'NY', stk_cd: 'SPCX' }],
  ]);
  assert.deepEqual(svc.todayOrders().map((o) => o.cancelled), [true, true]);
});

// ---------- 거절 처리와 기록 ----------
test('키움 거절: 장 시간 거절은 알기 쉬운 메시지, 사유·코드·장 상태를 기록', async () => {
  const { svc, dataDir } = makeService({
    fail: (apiId, body) => (body.stk_cd === '005930' ? '[2000](571489:장이 열리지않는 날입니다.)' : '[2000](RC4011) 주문수량이 매매단위에 맞지 않습니다'),
    marketStatus: async () => ({ krx: { label: '휴장(주말)', canOrder: false }, us: { label: '정규장', canOrder: true } }),
  });
  await rejects(svc.place({ token: (await svc.preview(domBuy())).token, code: otp() }), 502, /^장 운영 시간이 아니어서 주문이 거절됐습니다\.\n\(키움 응답: \[2000\]\(571489/);
  svc.lastOtpCounter = 0;
  // 문구로는 모르지만 장 시간표상 주문 불가 시간이면 그 사실을 덧붙임
  const { svc: svc2 } = makeService({
    fail: () => '[2000](RC4011) 주문수량이 매매단위에 맞지 않습니다',
    marketStatus: async () => ({ krx: { label: '휴장(주말)', canOrder: false } }),
  });
  await rejects(svc2.place({ token: (await svc2.preview(domBuy())).token, code: otp() }), 502, /휴장\(주말\) 상태라 장 시간 때문일 수 있습니다/);

  const log = fs.readFileSync(path.join(dataDir, 'orders.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(log.length, 1);
  assert.equal(log[0].ok, false);
  assert.equal(log[0].reason, 'market_closed');
  assert.equal(log[0].returnCode, 20);
  assert.equal(log[0].session, '휴장(주말)');
  assert.equal(log[0].error, '[2000](571489:장이 열리지않는 날입니다.)'); // 'kt10000 조회 실패 (HTTP 200):' 접두어 제거
  assert.equal(svc.usedTodayKrw(), 0); // 실패한 주문은 한도에 안 쌓임
});

// ---------- 체결 상태 ----------
// 가짜 키움 체결 조회 결과를 state 로 바꿔 가며 확인
const broker = (state) => async (apiId) => {
  if (apiId === 'ka10075') return { oso: state.domOpen || [] };
  if (apiId === 'ka10076') return { cntr: state.domFills || [] };
  if (apiId === 'ust21510') return { result_lsit: state.us || [] }; // 문서 예시의 오타 키도 받아야 함
  return {};
};

test('체결 상태: 키움 조회 결과를 주문에 붙이고, 앱 밖 주문은 others 로', async () => {
  const state = {
    domOpen: [
      { ord_no: '0000001', stk_cd: '005930', stk_nm: '삼성전자', io_tp_nm: '+매수', trde_tp: '보통', ord_qty: '2', oso_qty: '1', ord_pric: '100000', cntr_tot_amt: '99500', ord_stt: '접수', tm: '091500' },
      { ord_no: '0000099', stk_cd: '000660', stk_nm: 'SK하이닉스', io_tp_nm: '-매도', trde_tp: '보통', ord_qty: '3', oso_qty: '3', ord_pric: '1200000', cntr_tot_amt: '0', ord_stt: '접수', tm: '093000' },
    ],
    domFills: [],
    us: [{ ord_no: '000000002', stk_cd: 'SPCX', frgn_stk_nm: '스페이스X', slby_tp: '2', slby_tp_nm: '매수', frgn_trde_nm: '지정가', ord_qty: '000000000001', cntr_qty: '000000000001', ord_remnq: '000000000000', ord_uv: '150.0000', cntr_uv: '149.5000', ord_stat: '체결', ord_time: '23:31:00' }],
  };
  const { svc } = makeService({ broker: broker(state) });
  await svc.place({ token: (await svc.preview(domBuy({ qty: 2 }))).token, code: otp() });
  svc.lastOtpCounter = 0;
  await svc.place({ token: (await svc.preview({ market: 'us', side: 'buy', priceType: 'limit', code: 'SPCX', qty: 1, price: 150 })).token, code: otp() });

  const r = await svc.todayWithStatus({ fresh: true });
  const [us, dom] = r.orders;
  assert.deepEqual([dom.status.label, dom.status.filledQty, dom.status.remainQty, dom.status.fillPrice], ['일부 체결', 1, 1, 99500]);
  assert.deepEqual([us.status.label, us.status.filledQty, us.status.fillPrice], ['체결', 1, 149.5]);
  assert.equal(r.others.length, 1);
  assert.deepEqual([r.others[0].ordNo, r.others[0].side, r.others[0].status.label], ['0000099', 'sell', '미체결']);
});

test('체결 상태: 조회 실패는 errors 로 알리고 나머지는 그대로', async () => {
  const { svc } = makeService({ broker: async (apiId) => { if (apiId === 'ust21510') throw new Error('us down'); return {}; } });
  await svc.place({ token: (await svc.preview(domBuy())).token, code: otp() });
  const r = await svc.todayWithStatus({ fresh: true });
  assert.equal(r.errors.us, 'us down');
  assert.equal(r.orders[0].status, null); // 키움 목록에 없으면 상태 없음
});

// ---------- 정정 ----------
test('정정: 남은 수량 전부를 새 가격으로, 최신 주문번호로 이어서 정정·취소', async () => {
  const state = { domOpen: [] };
  const { svc, calls } = makeService({ broker: broker(state) });
  const placed = await svc.place({ token: (await svc.preview(domBuy({ qty: 2, price: 95000 }))).token, code: otp() });
  state.domOpen = [{ ord_no: placed.ordNo, stk_cd: '005930', io_tp_nm: '+매수', ord_qty: '2', oso_qty: '2', ord_pric: '95000', cntr_tot_amt: '0', ord_stt: '접수' }];

  await rejects(svc.modify({ ordNo: placed.ordNo, price: 95000, code: otp() }), 400, /같습니다/);
  await rejects(svc.modify({ ordNo: placed.ordNo, price: 96000, code: PIN }), 401); // OTP 모드에서 PIN 불가

  svc.lastOtpCounter = 0;
  const m1 = await svc.modify({ ordNo: placed.ordNo, price: 97000, code: otp() });
  assert.equal(m1.ok, true);
  assert.deepEqual(calls.at(-1), { endpoint: '/api/dostk/ordr', apiId: 'kt10002', body: { dmst_stex_tp: 'KRX', orig_ord_no: placed.ordNo, stk_cd: '005930', mdfy_qty: '0', mdfy_uv: '97000', mdfy_cond_uv: '' } });
  assert.equal(svc.usedTodayKrw(), 190000 + 4000); // 올린 만큼(2주 × 2,000원) 하루 한도 사용

  const o = svc.todayOrders()[0];
  assert.deepEqual([o.currentOrdNo, o.price, o.modified], [m1.ordNo, 97000, 1]);

  // 두 번째 정정은 새 주문번호로
  state.domOpen = [{ ord_no: m1.ordNo, stk_cd: '005930', io_tp_nm: '+매수', ord_qty: '2', oso_qty: '2', ord_pric: '97000', cntr_tot_amt: '0', ord_stt: '접수' }];
  svc.lastOtpCounter = 0;
  const m2 = await svc.modify({ ordNo: placed.ordNo, price: 96000, code: otp() });
  assert.equal(calls.at(-1).body.orig_ord_no, m1.ordNo);
  assert.equal(svc.usedTodayKrw(), 194000); // 내리면 한도를 더 쓰지 않음

  // 취소도 최신 주문번호로
  await svc.cancel({ ordNo: placed.ordNo, code: PIN });
  assert.deepEqual(calls.at(-1).body, { dmst_stex_tp: 'KRX', orig_ord_no: m2.ordNo, stk_cd: '005930', cncl_qty: '0' });
  assert.equal(svc.todayOrders()[0].cancelled, true);
  await rejects(svc.modify({ ordNo: placed.ordNo, price: 95000, code: otp() }), 400, /취소한 주문/);
});

test('정정: 이미 체결됐거나 한도를 넘으면 거부, 미국은 ust20002, 시장가는 불가', async () => {
  const state = { domOpen: [], domFills: [], us: [] };
  const { svc, calls } = makeService({ broker: broker(state) });
  const d = await svc.place({ token: (await svc.preview(domBuy({ qty: 5, price: 100000 }))).token, code: otp() });
  state.domFills = [{ ord_no: d.ordNo, stk_cd: '005930', io_tp_nm: '+매수', ord_qty: '5', cntr_qty: '5', oso_qty: '0', ord_pric: '100000', cntr_pric: '100000', ord_stt: '체결' }];
  svc.lastOtpCounter = 0;
  await rejects(svc.modify({ ordNo: d.ordNo, price: 99000, code: otp() }), 400, /이미 모두 체결/);

  state.domFills = [];
  state.domOpen = [{ ord_no: d.ordNo, stk_cd: '005930', io_tp_nm: '+매수', ord_qty: '5', oso_qty: '5', ord_pric: '100000', cntr_tot_amt: '0' }];
  await rejects(svc.modify({ ordNo: d.ordNo, price: 210000, code: otp() }), 400, /1회 주문 한도/); // 5주 × 21만 = 105만

  svc.lastOtpCounter = 0;
  const u = await svc.place({ token: (await svc.preview({ market: 'us', side: 'buy', priceType: 'limit', code: 'SPCX', qty: 1, price: 150 })).token, code: otp() });
  state.us = [{ ord_no: u.ordNo, stk_cd: 'SPCX', slby_tp: '2', ord_qty: '1', cntr_qty: '0', ord_remnq: '1', ord_uv: '150', ord_stat: '접수' }];
  svc.lastOtpCounter = 0;
  await svc.modify({ ordNo: u.ordNo, price: 151.25, code: otp() });
  assert.deepEqual(calls.at(-1), { endpoint: '/api/us/ordr', apiId: 'ust20002', body: { orig_ord_no: u.ordNo, stex_tp: 'NY', stk_cd: 'SPCX', mdfy_uv: '151.25', stop_pric: '' } });

  svc.lastOtpCounter = 0;
  const mkt = await svc.place({ token: (await svc.preview(domBuy({ priceType: 'market', price: undefined }))).token, code: otp() });
  await rejects(svc.modify({ ordNo: mkt.ordNo, price: 99000, code: otp() }), 400, /지정가 주문만/);
});

test('미국 종목코드는 대소문자를 지키고, 시세 조회가 찾아 준 실제 코드로 주문 (BRKb)', async () => {
  const { svc, calls } = makeService();
  const seen = [];
  svc.d.getQuote = async (market, code) => { seen.push(code); return { code: 'BRKb', name: '버크셔 해서웨이 B', curPrice: 150, exchange: 'NY' }; };
  for (const input of ['BRKb', 'brkb', 'BRK.B']) {
    svc.lastOtpCounter = 0;
    const p = await svc.preview({ market: 'us', side: 'buy', priceType: 'limit', code: input, qty: 1, price: 150 });
    await svc.place({ token: p.token, code: otp() });
    assert.equal(calls.at(-1).body.stk_cd, 'BRKb');
  }
  assert.deepEqual(seen, ['BRKb', 'brkb', 'BRK.B']); // 입력을 대문자로 바꾸지 않고 넘김
  assert.equal((await svc.preview(domBuy({ code: '0001a0' }))).order.code, '0001A0'); // 국내는 대문자로
});

test('주문가능금액 부족: 키움에 보내기 전에 막고, 못 쓰는 돈의 이유를 알려 줌', async () => {
  const { svc, calls } = makeService();
  svc.d.getPortfolio = async () => ({ domestic: { holdings: [], deposit: { orderable: 500_000 } } });
  await rejects(svc.preview(domBuy({ qty: 6 })), 400, /주문가능금액이 부족합니다. 필요 600,000원, 주문가능 500,000원\.$/);

  svc.d.getPortfolio = async () => ({
    domestic: { holdings: [], deposit: { orderable: 0, krwForUs: 593053 } },
    us: { summary: { fxRate: 1400 }, holdings: [], deposit: { usd: 378.2, usdOrderable: 100, usdPendingBuy: 378.19 } },
  });
  await rejects(svc.preview(domBuy()), 400, /원화 593,053원은 미국 주식 원화주문용/);
  await rejects(svc.preview({ market: 'us', side: 'buy', priceType: 'limit', code: 'SPCX', qty: 1, price: 150 }), 400, /필요 \$150\.00, 주문가능 \$100\.00\. 달러 예수금 \$378\.20 중 \$378\.19는 이미 거래한 주식의 결제 대금/);
  svc.d.getPortfolio = async () => ({ us: { summary: { fxRate: 1400 }, holdings: [], deposit: { usd: 378.2, usdOrderable: 88.71, usdPendingBuy: 720.65 } } });
  await rejects(svc.preview({ market: 'us', side: 'buy', priceType: 'limit', code: 'SPCX', qty: 1, price: 150 }), 400, /결제 대금 \$720\.65에 모두 쓰이고, 모자란 \$342\.45는 원화주문 설정금에서 충당/);
  assert.equal(calls.length, 0);

  // 예수금 조회가 실패했으면 막지 않음
  svc.d.getPortfolio = async () => ({ domestic: { holdings: [], deposit: null } });
  await svc.preview(domBuy());
});

test('키움이 증거금 부족으로 거절하면 이유를 붙여 알려 줌', async () => {
  const { svc } = makeService({ fail: () => '[2000](571999:매수증거금이 부족합니다)' });
  const p = await svc.preview(domBuy());
  svc.d.getPortfolio = async () => ({ domestic: { deposit: { orderable: 0, krwForUs: 10000 } } });
  await assert.rejects(svc.place({ token: p.token, code: otp() }), (e) => {
    assert.equal(e.reason, 'insufficient');
    assert.match(e.message, /^주문가능금액\(증거금\)이 부족해서 거절됐습니다\. 원화 10,000원은/);
    assert.match(e.message, /키움 응답: \[2000\]\(571999:매수증거금이 부족합니다\)/);
    return true;
  });
});
