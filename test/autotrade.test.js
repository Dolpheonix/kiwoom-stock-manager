// 자동매매 1단계(모의 실행): 가짜 시세·장 상태로 규칙 실행, 예산 장부, 중복 방지, 자동 정지 확인
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { AutoTrader, limitPrice, krxTick } = require('../autotrade');

const OPEN = { krx: { regular: true }, us: { regular: true } };

function make(opts = {}) {
  const dataDir = opts.dataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'auto-test-'));
  const prices = { 'us:SPCX': 80, 'us:BRKb': 500, 'dom:005930': 100_000, ...opts.prices };
  const ctx = { prices, market: opts.market || OPEN, quoteCalls: 0, locked: false, now: Date.parse('2026-12-28T15:00:00Z') };
  const at = new AutoTrader({
    env: { DATA_DIR: dataDir, AUTOTRADE_ENABLED: '1', AUTOTRADE_FEE_US: '0.0025', AUTOTRADE_FEE_DOM: '0.00015', ...opts.env },
    now: () => ctx.now,
    isLocked: () => ctx.locked,
    getMarketStatus: async () => ctx.market,
    getQuote: async (market, code) => {
      ctx.quoteCalls++;
      // 대소문자 다른 미국 코드는 실제 코드로 (BRKB → BRKb)
      const real = market === 'us' && code.toUpperCase() === 'BRKB' ? 'BRKb' : code;
      const p = ctx.prices[`${market}:${real}`];
      if (p instanceof Error) throw p;
      if (p == null) throw new Error('종목 정보가 없습니다');
      return { code: real, name: `이름-${real}`, curPrice: p };
    },
  });
  return { at, ctx, dataDir };
}
const rejects = (p, status, re) => assert.rejects(p, (e) => { assert.equal(e.status, status, e.message); if (re) assert.match(e.message, re); return true; });

test('꺼져 있으면 설정 API 가 403, 평가도 하지 않음', async () => {
  const { at, ctx } = make({ env: { AUTOTRADE_ENABLED: '' } });
  assert.equal(at.enabled, false);
  assert.throws(() => at.setBudget({ market: 'us', amount: 88 }), (e) => e.status === 403);
  await rejects(at.addRule({ market: 'us', code: 'SPCX', type: 'buy_below', price: 80, qty: 1 }), 403);
  assert.equal((await at.tick()).result, '꺼짐');
  assert.equal(ctx.quoteCalls, 0);
});

test('예산: 설정·검증, 예산 없이 모의 실행 불가, 실전 모드는 아직 불가', () => {
  const { at } = make();
  assert.throws(() => at.setMode('paper'), /먼저 예산/);
  assert.throws(() => at.setMode('real'), /2단계/);
  assert.throws(() => at.setBudget({ market: 'us', amount: -1 }), /0 이상/);
  assert.throws(() => at.setBudget({ market: 'us', amount: 20000 }), /상한/);
  const s = at.setBudget({ market: 'us', amount: 88.714 });
  assert.deepEqual([s.summary.us.budget, s.summary.us.cash], [88.71, 88.71]);
  assert.equal(at.setMode('paper').mode, 'paper');
});

test('규칙 등록: 검증, 실제 코드로 저장, 예산을 넘는 매수 규칙 거부, 이미 조건 충족이면 경고', async () => {
  const { at } = make();
  at.setBudget({ market: 'us', amount: 88.71 });
  await rejects(at.addRule({ market: 'us', code: 'SPCX', type: 'nope', price: 1, qty: 1 }), 400, /규칙 정보/);
  await rejects(at.addRule({ market: 'us', code: 'SPCX', type: 'buy_below', price: 0, qty: 1 }), 400, /기준 가격/);
  await rejects(at.addRule({ market: 'us', code: 'SPCX', type: 'buy_below', price: 70, qty: 0 }), 400, /1주 이상/);
  await rejects(at.addRule({ market: 'dom', code: '005930', type: 'buy_below', price: 99999.5, qty: 1 }), 400, /정수/);
  await rejects(at.addRule({ market: 'us', code: 'NONE', type: 'buy_below', price: 10, qty: 1 }), 400, /종목을 확인할 수 없습니다/);
  await rejects(at.addRule({ market: 'us', code: 'BRKB', type: 'buy_below', price: 480, qty: 1 }), 400, /예산\(\$88\.71\)으로 살 수 없는/);
  const { rule, warning } = await at.addRule({ market: 'us', code: 'SPCX', type: 'buy_below', price: 75, qty: 1 });
  assert.deepEqual([rule.code, rule.name, rule.status, warning], ['SPCX', '이름-SPCX', 'active', null]);
  const r2 = await at.addRule({ market: 'us', code: 'brkb', type: 'sell_above', price: 400, qty: '' });
  assert.deepEqual([r2.rule.code, r2.rule.qty], ['BRKb', 0]); // 매도 수량 비우면 전량(0)
  assert.match(r2.warning, /이미 조건을 만족/);
});

test('조건 주문 흐름: 도달 시 모의 매수 → 익절 매도, 장부·수수료·실현손익', async () => {
  const { at, ctx } = make();
  at.setBudget({ market: 'us', amount: 200 });
  at.setMode('paper');
  await at.addRule({ market: 'us', code: 'SPCX', type: 'buy_below', price: 75, qty: 2 });
  await at.addRule({ market: 'us', code: 'SPCX', type: 'sell_above', price: 90, qty: '' });
  await at.addRule({ market: 'us', code: 'SPCX', type: 'sell_below', price: 60, qty: '' });

  assert.match((await at.tick()).result, /조건 미충족/); // 80 > 75. 매도 규칙은 보유가 없어 평가 안 함
  assert.equal(ctx.quoteCalls, 3 + 1); // 등록 3번 + 평가 1번 (같은 종목은 한 번만 조회)

  ctx.prices['us:SPCX'] = 74;
  assert.equal((await at.tick()).result, '1건 실행');
  let s = at.status();
  assert.deepEqual(s.positions.map((p) => [p.code, p.qty, p.avgPrice]), [['SPCX', 2, 74]]);
  assert.equal(s.summary.us.cash, 200 - 148 - 0.37); // 수수료 0.25%
  assert.equal(s.rules[0].status, 'fired');

  ctx.prices['us:SPCX'] = 91;
  assert.equal((await at.tick()).result, '1건 실행');
  s = at.status();
  assert.equal(s.positions.length, 0);
  const fee2 = 182 * 0.0025;
  assert.equal(s.summary.us.cash, Math.round((200 - 148 - 0.37 + 182 - fee2) * 100) / 100);
  assert.equal(s.summary.us.realized, Math.round(((91 - 74) * 2 - fee2) * 100) / 100);
  assert.equal(s.summary.us.fees, Math.round((0.37 + fee2) * 100) / 100);
  assert.deepEqual(s.rules.map((r) => r.status), ['fired', 'fired', 'active']); // 손절 규칙은 보유가 없어 대기

  const orders = at.recentLog().filter((l) => l.type === 'paper_order');
  assert.deepEqual(orders.map((o) => [o.side, o.qty, o.price, o.limitPrice]), [['sell', 2, 91, 90.09], ['buy', 2, 74, 74.74]]);
});

test('정규장이 아니면 시세도 조회하지 않음, 정지·긴급 차단 중에는 평가하지 않음', async () => {
  const { at, ctx } = make({ market: { krx: { regular: true }, us: { regular: false } } });
  at.setBudget({ market: 'us', amount: 100 });
  at.setMode('paper');
  await at.addRule({ market: 'us', code: 'SPCX', type: 'buy_below', price: 90, qty: 1 });
  const before = ctx.quoteCalls;
  assert.equal((await at.tick()).result, '정규장 시간이 아님');
  assert.equal(ctx.quoteCalls, before);
  ctx.market = OPEN;
  ctx.locked = true;
  assert.equal((await at.tick()).result, '긴급 차단 중');
  ctx.locked = false;
  at.setMode('off');
  assert.equal((await at.tick()).result, '꺼짐');
  assert.equal(ctx.quoteCalls, before);
});

test('예산이 모자라면 규칙을 실패 처리하고 다시 시도하지 않음', async () => {
  const { at, ctx } = make();
  at.setBudget({ market: 'us', amount: 100 });
  at.setMode('paper');
  await at.addRule({ market: 'us', code: 'SPCX', type: 'buy_below', price: 85, qty: 1 });
  await at.addRule({ market: 'us', code: 'SPCX', type: 'buy_below', price: 85, qty: 1 });
  assert.equal((await at.tick()).result, '1건 실행'); // 첫 규칙 80달러 매수 → 남은 현금 19.8
  const s = at.status();
  assert.equal(s.rules[1].status, 'failed');
  assert.match(s.rules[1].note, /예산 부족/);
  ctx.prices['us:SPCX'] = 1;
  assert.equal((await at.tick()).result, '활성 규칙 없음');
});

test('중복 방지: 실행한 규칙은 재시작(다시 읽기) 후에도 다시 실행되지 않음', async () => {
  const first = make();
  first.at.setBudget({ market: 'us', amount: 100 });
  first.at.setMode('paper');
  await first.at.addRule({ market: 'us', code: 'SPCX', type: 'buy_below', price: 85, qty: 1 });
  await first.at.tick();
  const again = make({ dataDir: first.dataDir }).at;
  assert.equal(again.state.mode, 'paper');
  assert.equal(again.status().rules[0].status, 'fired');
  assert.equal(again.status().positions[0].qty, 1);
  assert.equal((await again.tick()).result, '활성 규칙 없음');
});

test('자동 정지: 시세 3번 연속 실패, 하루 최대 주문 수 도달. 다시 시작하면 재개', async () => {
  const { at, ctx } = make({ env: { AUTOTRADE_MAX_ORDERS_PER_DAY: '2' } });
  at.setBudget({ market: 'us', amount: 1000 });
  at.setMode('paper');
  await at.addRule({ market: 'us', code: 'SPCX', type: 'buy_below', price: 50, qty: 1 });
  ctx.prices['us:SPCX'] = new Error('timeout');
  await at.tick(); await at.tick();
  assert.equal(at.state.halted, null);
  await at.tick();
  assert.match(at.state.halted.reason, /3번 연속 실패.*timeout/);
  assert.equal((await at.tick()).result, '정지됨');
  at.resume();
  ctx.prices['us:SPCX'] = 40;
  await at.addRule({ market: 'us', code: 'SPCX', type: 'buy_below', price: 50, qty: 1 }); // 처음 규칙과 함께 2개
  assert.equal((await at.tick()).result, '2건 실행');
  assert.equal(at.state.halted, null);
  // 3번째: 같은 날 한도 초과 → 정지, 규칙은 그대로 남음
  await at.addRule({ market: 'us', code: 'SPCX', type: 'buy_below', price: 50, qty: 1 });
  await at.tick();
  assert.match(at.state.halted.reason, /하루 최대 주문 수\(2건\)/);
  assert.equal(at.status().rules.filter((r) => r.status === 'active').length, 1);
  // 다음 날(KST)에는 다시 가능
  ctx.now += 24 * 3600_000;
  at.resume();
  assert.equal((await at.tick()).result, '1건 실행');
});

test('예산 변경은 보유가 있으면 불가, 장부 초기화로 되돌림', async () => {
  const { at } = make();
  at.setBudget({ market: 'us', amount: 100 });
  at.setMode('paper');
  await at.addRule({ market: 'us', code: 'SPCX', type: 'buy_below', price: 85, qty: 1 });
  await at.tick();
  assert.throws(() => at.setBudget({ market: 'us', amount: 50 }), /보유한 종목/);
  const s = at.resetLedger({ market: 'us' });
  assert.deepEqual([s.positions.length, s.summary.us.cash, s.summary.us.fees], [0, 100, 0]);
  assert.equal(at.setBudget({ market: 'us', amount: 50 }).summary.us.cash, 50);
});

test('실전 전환 시 낼 지정가: 현재가 ±1%, 국내는 호가 단위로', () => {
  assert.equal(limitPrice('us', 'buy', 74), 74.74);
  assert.equal(limitPrice('us', 'sell', 91), 90.09);
  assert.equal(limitPrice('dom', 'buy', 100_000), 101_000);
  assert.equal(limitPrice('dom', 'sell', 183_900), 182_000); // 182,061 → 100원 단위 내림
  assert.deepEqual([krxTick(1500), krxTick(4000), krxTick(15000), krxTick(30000), krxTick(150000), krxTick(300000), krxTick(600000)], [1, 5, 10, 50, 100, 500, 1000]);
});
