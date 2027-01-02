// 매매 일지 단위 테스트. 키움 호출은 모두 가짜
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Journal, periodOf } = require('../journal');
const { MemoStore } = require('../memo');
const { OrderService } = require('../order');

const DAY = 86400_000;
const ymd = (ago) => new Date(Date.now() + 9 * 3600_000 - ago * DAY).toISOString().slice(0, 10);
const raw = (ago) => ymd(ago).replace(/-/g, '');
// 한국 시간 낮 12시로 고정해 자정 근처에 테스트를 돌려도 날짜가 흔들리지 않게 함
const noon = (ago) => new Date(ymd(ago) + 'T12:00:00+09:00').toISOString();

const usOrder = (o = {}) => ({ ord_dt: raw(5), ord_time: '22:47:17', ord_no: '000029711', stk_cd: 'SPCX', stk_nm: '스페이스X', slby_tp_nm: '매도', ord_qty: '000000000005', cntr_qty: '000000000005', ord_remnq: '000000000000', ord_uv: '147.3400', cntr_uv: '155.0660', mdfy_qty: '000000000000', cncl_qty: '000000000000', trde_tp: '시장가', inpt_chnl_tp_nm: '영웅문S#', ...o });
const usPl = (o = {}) => ({ sell_dt: raw(5), stk_cd: 'SPCX', frgn_stk_nm: '스페이스X', sell_qty: '000000000005', avg_buy_uv: '134.08', avg_sell_uv: '155.07', cmsn_tax: '3.63', pl_amt: '101.30', pl_rt: '15.11', krw_chg_pl_amt: '000000000131989', ...o });

function setup(responses = {}) {
  const env = { DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'journal-test-')) };
  const calls = [];
  const callTr = async (endpoint, apiId, body) => { calls.push([apiId, body]); const r = responses[apiId]; if (r instanceof Error) throw r; return typeof r === 'function' ? r(body) : r || {}; };
  const orders = new OrderService({ mode: 'real', env, callTr });
  const memos = new MemoStore({ mode: 'real', env });
  const journal = new Journal({ callTr, memos, orders, pause: async () => {}, getPortfolio: async () => responses.portfolio });
  const logOrder = (o) => orders.log({ type: 'order', mode: 'real', ok: true, market: 'us', code: 'SPCX', name: '스페이스X', side: 'sell', priceType: 'limit', qty: 5, price: 150, ordNo: '000029711', ...o });
  return { journal, memos, orders, calls, logOrder };
}

test('기간: 90일씩 겹치지 않게 나눔', () => {
  const a = periodOf(0), b = periodOf('1');
  assert.equal(a.end, ymd(0));
  assert.equal((new Date(a.start) - new Date(b.end)) / DAY, 1);
  assert.equal((new Date(a.end) - new Date(a.start)) / DAY, 89);
  assert.equal(periodOf(-3).page, 0);
  assert.equal(periodOf('abc').page, 0);
  assert.equal(periodOf(999).page, 20);
});

test('판 거래: 손익에 살 때·팔 때 메모를 붙이고 시장별로 합산', async () => {
  const { journal, memos } = setup({
    ust21530: { result_list: [usPl(), usPl({ sell_dt: raw(7), stk_cd: 'SKHY', frgn_stk_nm: 'SK하이닉스(ADR)', pl_amt: '-19.01', pl_rt: '-5.03' })] },
    ust21180: { result_list: [usOrder()] },
  });
  memos.addManual({ market: 'us', code: 'SPCX', side: 'buy', tradeDate: ymd(30), memo: { why: '산 이유' } });
  memos.addManual({ market: 'us', code: 'SPCX', side: 'buy', tradeDate: ymd(60), memo: { why: '더 예전 매수' } });
  memos.addManual({ market: 'us', code: 'SPCX', side: 'buy', tradeDate: ymd(1), memo: { why: '판 뒤에 다시 산 것' } });
  memos.addManual({ market: 'us', code: 'SPCX', side: 'sell', tradeDate: ymd(5), memo: { why: '판 이유', lesson: '배운 점' } });
  const r = await journal.trades(0);
  assert.deepEqual(r.items.map((t) => [t.code, t.pl, t.plKrw]), [['SPCX', 101.3, 131989], ['SKHY', -19.01, 131989]]);
  assert.deepEqual(r.items[0].buyMemos.map((m) => m.why), ['산 이유', '더 예전 매수']);
  assert.deepEqual(r.items[0].sellMemos.map((m) => m.lesson), ['배운 점']);
  assert.deepEqual(r.items[1].sellMemos, []);
  assert.deepEqual([r.totals.us.count, r.totals.us.wins, Math.round(r.totals.us.pl * 100)], [2, 1, 8229]);
  assert.equal(r.totals.dom, undefined);
  assert.deepEqual(r.errors, {});
});

test('판 거래: 같은 날 같은 종목은 한 줄로, 국내 종목코드 앞 A 제거', async () => {
  const row = (o) => ({ dt: raw(3), stk_cd: 'A005930', stk_nm: '삼성전자', cntr_qty: '1', buy_uv: '90000', cntr_pric: '+100000', tdy_sel_pl: '9700', pl_rt: '+10.78', tdy_trde_cmsn: '100', tdy_trde_tax: '200', ...o });
  const { journal } = setup({ ka10073: { dt_stk_rlzt_pl: [row(), row({ cntr_qty: '3', cntr_pric: '104000', tdy_sel_pl: '41000' })] } });
  const [t, ...rest] = (await journal.trades(0)).items;
  assert.equal(rest.length, 0);
  assert.deepEqual([t.code, t.qty, t.sellPrice, t.pl, t.fee], ['005930', 4, 103000, 50700, 600]);
  assert.equal(t.plRate.toFixed(2), '14.08');
});

test('한쪽 조회가 실패해도 나머지는 보여 주고, 실패는 기억하지 않음', async () => {
  const res = { ust21530: { result_list: [usPl()] }, ka10073: new Error('국내 실패') };
  const { journal } = setup(res);
  const r = await journal.trades(0);
  assert.equal(r.items.length, 1);
  assert.equal(r.errors.dom, '국내 실패');
  res.ka10073 = {};
  assert.deepEqual((await journal.trades(0)).errors, {});
});

test('거래가 없는 기간에 키움이 오류로 답해도 빈 목록으로 봄', async () => {
  const { journal } = setup({ ust21530: new Error('ust21530 조회 실패 (HTTP 200): [2000](571758:조회내역이 없습니다.)') });
  const r = await journal.trades(1);
  assert.deepEqual([r.items, r.errors], [[], {}]);
});

test('지난 주문: 앱 주문과 키움 내역을 합치고, 밖에서 낸 주문도 표시', async () => {
  const { journal, memos, logOrder } = setup({ ust21180: { result_list: [usOrder(), usOrder({ ord_dt: raw(9), ord_no: '92885', slby_tp_nm: '매수', trde_tp: '지정가', ord_uv: '134.0800', cntr_uv: '134.0800' })] } });
  logOrder({ ts: noon(5) });
  const r = await journal.pastOrders(0);
  assert.deepEqual(r.items.map((o) => [o.source, o.side, o.result.label, o.fillPrice]), [['app', 'sell', '체결', 155.066], ['broker', 'buy', '체결', 134.08]]);
  // 밖에서 낸 주문에 메모
  const o = await journal.findOrder('us', '000092885', ymd(9));
  memos.addForOrder(o, { why: '영웅문에서 삼' });
  assert.equal((await journal.pastOrders(0)).items[1].memo.why, '영웅문에서 삼');
  assert.equal((await journal.pastOrders(0)).items[0].memo, null);
  assert.equal(await journal.findOrder('us', '000092885', ymd(8)), null);
  assert.equal(await journal.findOrder('us', '1', '이상한 날짜'), null);
});

test('지난 주문: 같은 번호라도 날짜가 다르면 다른 주문, 정정으로 나뉜 체결은 합침', async () => {
  const { journal, orders, logOrder } = setup({ ust21180: { result_list: [
    usOrder({ cntr_qty: '000000000002', cntr_uv: '150' }), usOrder({ ord_no: '30000', cntr_qty: '000000000003', cntr_uv: '155' }), usOrder({ ord_dt: raw(40) }),
  ] } });
  logOrder({ ts: noon(5) });
  orders.log({ ts: new Date(new Date(noon(5)).getTime() + 1000).toISOString(), type: 'modify', mode: 'real', ok: true, market: 'us', code: 'SPCX', origOrdNo: '000029711', ordNo: '30000', price: 155 });
  const r = await journal.pastOrders(0);
  assert.deepEqual(r.items.map((o) => [o.source, o.result.label, o.result.filledQty, o.fillPrice]), [['app', '체결', 5, 153], ['broker', '체결', 5, 155.066]]);
});

test('국내 지난 주문: 거래한 날과 앱에서 주문한 날만 하루씩 조회', async () => {
  const { journal, calls, logOrder } = setup({
    kt00015: { trst_ovrl_trde_prps_array: [{ cntr_dt: raw(4), trde_dt: raw(2) }, { cntr_dt: raw(4) }] },
    kt00007: (b) => ({ acnt_ord_cntr_prps_dtl: b.ord_dt === raw(4) ? [{ ord_no: '0000050', stk_cd: 'A069500', stk_nm: 'KODEX 200', trde_tp: '시장가', io_tp_nm: '현금매수', ord_qty: '0000000001', ord_uv: '0000000000', cntr_qty: '0000000001', cntr_uv: '0000004900', ord_remnq: '0000000000', ord_tm: '13:05:43', comm_ord_tp: '영웅문4', mdfy_cncl: '' }] : [] }),
  });
  logOrder({ ts: noon(6), market: 'dom', code: '005930', side: 'buy' });
  const r = await journal.pastOrders(0);
  assert.deepEqual(calls.filter(([id]) => id === 'kt00007').map(([, b]) => b.ord_dt), [raw(4), raw(6)]);
  assert.deepEqual(r.items.map((o) => [o.code, o.priceType, o.fillPrice, o.result?.label]), [['069500', 'market', 4900, '체결'], ['005930', 'limit', 0, undefined]]);
  await journal.pastOrders(0);
  assert.equal(calls.filter(([id]) => id === 'kt00007').length, 2); // 다시 봐도 재조회하지 않음
});

test('돌아보기: 산 이유별, 계획대로 했는지별로 묶음', async () => {
  const { journal, memos, calls } = setup({
    ust21530: (b) => ({ result_list: b.end_dt === raw(0) ? [usPl({ stk_cd: 'AAA', pl_amt: '100', pl_rt: '10' }), usPl({ stk_cd: 'BBB', pl_amt: '-50', pl_rt: '-20' }), usPl({ stk_cd: 'CCC', pl_amt: '7', pl_rt: '1' })] : [] }),
    ka10073: (b) => ({ dt_stk_rlzt_pl: b.end_dt === raw(0) ? [{ dt: raw(3), stk_cd: 'A005930', stk_nm: '삼성전자', cntr_qty: '1', buy_uv: '90000', cntr_pric: '99000', tdy_sel_pl: '9000', pl_rt: '10' }] : [] }),
  });
  const buy = (code, ago, tag, market = 'us') => memos.addManual({ market, code, side: 'buy', tradeDate: ymd(ago), memo: { tag } });
  const sell = (code, ago, asPlanned, market = 'us') => memos.addManual({ market, code, side: 'sell', tradeDate: ymd(ago), memo: { asPlanned } });
  buy('AAA', 100, '실적'); buy('AAA', 20, '추가매수'); sell('AAA', 5, true);
  buy('BBB', 40, '저평가'); buy('BBB', 10, '실적'); sell('BBB', 5, false);
  buy('005930', 10, '추가매수', 'dom'); sell('005930', 3, true, 'dom');
  const wrong = buy('CCC', 10, '뉴스');
  journal.d.markCancelled = (list) => list.map((m) => ({ ...m, cancelled: m.id === wrong.id }));
  const r = await journal.review();
  assert.deepEqual([r.total, r.withReason, r.withPlan, r.errors], [4, 3, 3, {}]);
  assert.deepEqual(r.byReason, [
    { key: '실적', count: 2, wins: 1, avgRate: -5, pl: { us: 50 } },
    { key: '추가매수', count: 1, wins: 1, avgRate: 10, pl: { dom: 9000 } },
    { key: null, count: 1, wins: 1, avgRate: 1, pl: { us: 7 } },
  ]);
  assert.deepEqual(r.byPlan, [
    { key: true, count: 2, wins: 2, avgRate: 10, pl: { us: 100, dom: 9000 } },
    { key: false, count: 1, wins: 0, avgRate: -20, pl: { us: -50 } },
    { key: null, count: 1, wins: 1, avgRate: 1, pl: { us: 7 } },
  ]);
  // 첫 메모가 100일 전이라 90일씩 두 번만 조회
  assert.equal(calls.filter(([id]) => id === 'ust21530').length, 2);
});

test('돌아보기: 메모가 없으면 최근 90일만 조회', async () => {
  const { journal, calls } = setup({ ust21530: { result_list: [usPl()] } });
  const r = await journal.review();
  assert.deepEqual([r.total, r.withReason, r.byReason.map((g) => g.key)], [1, 0, [null]]);
  assert.equal(calls.filter(([id]) => id === 'ust21530').length, 1);
});

test('들고 있는 종목: 매수 메모를 붙임', async () => {
  const { journal, memos } = setup({ portfolio: { domestic: { error: '조회 실패' }, us: { holdings: [{ code: 'ORCL', name: '오라클', qty: 6, avgPrice: 116.65, curPrice: 120, profit: 20, profitRate: 2.9 }] } } });
  memos.addManual({ market: 'us', code: 'ORCL', side: 'buy', memo: { wrongIf: '100 아래' } });
  const r = await journal.holdings();
  assert.equal(r.items[0].buyMemos[0].wrongIf, '100 아래');
  assert.equal(r.errors.dom, '조회 실패');
});
