// 통합 테스트용: `node -r test/helpers/fake-kiwoom.js server.js` 로 띄우면
// 키움 API 를 가짜 응답으로 대신하고, 그 밖의 외부 요청은 모두 막는다 (실제 주문·토큰 폐기가 절대 나가지 않음).
// 받은 요청은 FAKE_KIWOOM_LOG 파일에 한 줄씩 기록한다.

const fs = require('fs');
const LOG = process.env.FAKE_KIWOOM_LOG;
const TOKEN = 'fake-token-1234';

const fixtures = {
  kt00018: () => ({
    tot_pur_amt: '450000', tot_evlt_amt: '500000', tot_evlt_pl: '50000', tot_prft_rt: '11.11',
    acnt_evlt_remn_indv_tot: [{ stk_cd: 'A005930', stk_nm: '삼성전자', rmnd_qty: '5', trde_able_qty: '3', pur_pric: '90000', cur_prc: '+100000', pred_close_pric: '99000', pur_amt: '450000', evlt_amt: '500000', evltv_prft: '50000', prft_rt: '11.11', poss_rt: '100' }],
  }),
  kt00001: () => ({ entr: '500000', d1_entra: '500000', d2_entra: '500000', ord_alow_amt: '500000', pymn_alow_amt: '500000' }),
  ust21070: () => ({ result_list: [] }),
  ust21110: () => ({ result_list: [{ crnc_code: 'USD', fc_entra: '100.00', fc_ord_alowa: '100.00', fc_pymn_alowa: '100.00' }] }),
  ust21160: () => ({ usd_exch_rate: '1,400.00', d0_setl_dt: '20261228', d0_usd_fx_entr: '100.000' }),
  ka10095: () => ({ atn_stk_infr: [{ stk_cd: '005930', stk_nm: '삼성전자', cur_prc: '+100000', pred_pre: '+1000', flu_rt: '+1.01', trde_qty: '1000', open_pric: '99000', high_pric: '101000', low_pric: '98000', mac: '5970000' }] }),
  // 기본 지표: 일반 / 적자(PER 빈칸) / 우선주·ETF(모두 빈칸)
  ka10001: (n, b) => ({ stk_cd: b.stk_cd, per: '', eps: '', roe: '', pbr: '', bps: '', ...{ '005930': { per: '26.89', eps: '6564', roe: '10.9', pbr: '2.76', bps: '63997' }, '011170': { per: '', eps: '-47624', roe: '-15.1', pbr: '0.21', bps: '298452' } }[b.stk_cd] }),
  usa10100: (n, b) => ({ stex_tp: 'ND', stk_cd: b.stk_cd }),
  usa20100: (n, b) => ({ stex_tp: b.stex_tp, stk_cd: b.stk_cd, stk_nm: b.stk_cd === 'NVDA' ? '엔비디아' : b.stk_cd, stk_enm: b.stk_cd, cur_prc: '-100.0000', pred_pre: '-1.0000', flu_rt: '-0.99', acc_trde_qty: '1000', open_pric: '-101', high_pric: '+102', low_pric: '-99', '52wk_hgst_pric': '+200', '52wk_lwst_pric': '-50', mac: '100000' }),
  ka10099: () => ({ list: [] }),
  usa10099: () => ({ list: [] }),
  // 주문은 open 에 미체결로 쌓아 두고, 정정·취소하면 바꾼다 (ka10075 미체결 조회에 반영)
  kt10000: (n, b) => placeOrder(n, b, '+매수'),
  kt10001: (n, b) => placeOrder(n, b, '-매도'),
  kt10002: (n, b) => { const o = open.get(b.orig_ord_no); open.delete(b.orig_ord_no); const no = String(n).padStart(7, '0'); if (o) open.set(no, { ...o, ord_no: no, ord_pric: b.mdfy_uv }); return { ord_no: no, base_orig_ord_no: b.orig_ord_no, return_msg: '매수정정 주문입력이 완료되었습니다' }; },
  kt10003: (n, b) => { open.delete(b.orig_ord_no); return { ord_no: String(n).padStart(7, '0'), return_msg: '매수취소 주문입력이 완료되었습니다' }; },
  ka10075: () => ({ oso: [...open.values()] }),
  ka10076: () => ({ cntr: [] }),
  ust21510: () => ({ result_list: [] }),
  // 매매 일지: 최근 90일 조회에만 5일 전 미국 매도와 20일 전 매수(영웅문)를 돌려줌
  ka10073: () => ({ dt_stk_rlzt_pl: [] }),
  kt00015: () => ({ trst_ovrl_trde_prps_array: [], return_msg: '관련자료가없습니다' }),
  kt00007: () => ({ acnt_ord_cntr_prps_dtl: [] }),
  ust21530: (n, b) => ({ result_list: inRange(b) ? [{ sell_dt: ago(5), stk_cd: 'SPCX', frgn_stk_nm: '스페이스X', sell_qty: '000000000005', avg_buy_uv: '134.08', buy_amt: '670.40', avg_sell_uv: '155.07', sell_amt: '775.33', cmsn_tax: '3.63', pl_amt: '101.30', pl_rt: '15.11', krw_chg_pl_amt: '000000000131989' }] : [] }),
  ust21180: (n, b) => ({ result_list: inRange(b) ? [['20', '000092885', '매수', '지정가', '134.0800', '134.0800'], ['5', '000162704', '매도', '시장가', '147.3400', '155.0660']].map(([d, no, side, tp, uv, fill]) => ({ ord_dt: ago(d), ord_time: '21:29:27', ord_no: no, stk_cd: 'SPCX', stk_nm: '스페이스X', slby_tp_nm: side, ord_qty: '000000000005', cntr_qty: '000000000005', ord_remnq: '000000000000', mdfy_qty: '000000000000', ord_uv: uv, cntr_uv: fill, trde_tp: tp, inpt_chnl_tp_nm: '영웅문S#' })) : [] }),
};
const ago = (d) => new Date(Date.now() + 9 * 3600_000 - d * 86400_000).toISOString().slice(0, 10).replace(/-/g, '');
const inRange = (b) => b.strt_dt <= ago(20) && b.end_dt >= ago(5);
const open = new Map();
function placeOrder(n, b, io) {
  const no = String(n).padStart(7, '0');
  open.set(no, { ord_no: no, stk_cd: b.stk_cd, stk_nm: '삼성전자', io_tp_nm: io, trde_tp: b.trde_tp === '3' ? '시장가' : '보통', ord_qty: b.ord_qty, oso_qty: b.ord_qty, ord_pric: b.ord_uv || '0', cntr_tot_amt: '0', ord_stt: '접수', tm: '100000' });
  return { ord_no: no, return_msg: '정상적으로 처리되었습니다' };
}

// SEC 공시: NVDA 만 최근 회계연도 실적이 있는 회사로 (순이익 500만, EPS 5, 자본 2500만 달러)
const iso = (d) => new Date(Date.now() - d * 86400_000).toISOString().slice(0, 10);
function secResponse(path) {
  if (path === '/files/company_tickers.json') return { 0: { cik_str: 1045810, ticker: 'NVDA', title: 'NVIDIA CORP' } };
  const year = (val) => [{ start: iso(394), end: iso(30), val, form: '10-K', filed: iso(10) }];
  return { facts: { 'us-gaap': { NetIncomeLoss: { units: { USD: year(5e6) } }, EarningsPerShareDiluted: { units: { 'USD/shares': year(5) } }, StockholdersEquity: { units: { USD: [{ end: iso(30), val: 25e6, filed: iso(10) }] } } } } };
}

let n = 0;
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, opts = {}) => {
  const u = new URL(String(url));
  if (u.hostname === '127.0.0.1' || u.hostname === 'localhost') return realFetch(url, opts);
  if (/(^|\.)sec\.gov$/.test(u.hostname)) {
    if (LOG) fs.appendFileSync(LOG, JSON.stringify({ path: u.pathname, apiId: 'sec', agent: opts.headers?.['User-Agent'] }) + '\n');
    return new Response(JSON.stringify(secResponse(u.pathname)), { status: 200 });
  }
  if (!/(^|\.)kiwoom\.com$/.test(u.hostname)) throw new Error(`fake-kiwoom: 외부 요청 차단 ${u.hostname}`);

  const apiId = opts.headers?.['api-id'] || (u.pathname === '/oauth2/token' ? 'token' : '');
  const body = opts.body ? JSON.parse(opts.body) : {};
  if (LOG) fs.appendFileSync(LOG, JSON.stringify({ path: u.pathname, apiId, auth: opts.headers?.authorization, body }) + '\n');

  let data;
  if (u.pathname === '/oauth2/token') data = { token: TOKEN, token_type: 'bearer', expires_dt: '20991231235959', return_code: 0 };
  else if (u.pathname === '/oauth2/revoke') data = { return_code: 0, return_msg: '정상적으로 처리되었습니다' };
  else if (fixtures[apiId]) data = { return_code: 0, ...fixtures[apiId](++n, body) };
  else data = { return_code: 1, return_msg: `fake-kiwoom: ${apiId} 미지원` };
  return new Response(JSON.stringify(data), { status: 200, headers: { 'content-type': 'application/json', 'cont-yn': 'N', 'next-key': '' } });
};
