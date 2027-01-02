// 키움증권 REST API 프록시 + 정적 파일 서버 (외부 의존성 없음, Node 18+)
// APP KEY / SECRET 은 서버에만 두고 브라우저로 노출하지 않습니다.

const http = require('http');
const crypto = require('crypto');
const { createProvider } = require('./llm');
const { createWebSearch } = require('./websearch');
const { ChatAgent } = require('./chat');
const { OrderService, OrderError } = require('./order');
const { MemoStore, MemoError } = require('./memo');
const { Journal } = require('./journal');
const { SecFundamentals } = require('./sec');
const { MarketClock } = require('./market');
const { AutoTrader, AutoTradeError } = require('./autotrade');
const fs = require('fs');
const path = require('path');

// ---------- .env 로드 ----------
function loadEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!m || line.trim().startsWith('#')) continue;
    let v = m[2];
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (process.env[m[1]] === undefined) process.env[m[1]] = v;
  }
}
loadEnv(path.join(__dirname, '.env'));

const APP_KEY = process.env.KIWOOM_APP_KEY;
const SECRET_KEY = process.env.KIWOOM_SECRET_KEY;
const MODE = (process.env.KIWOOM_MODE || 'real').toLowerCase();
const PORT = Number(process.env.PORT) || 3000;
// 서버에 올릴 때: HOST 는 기본 127.0.0.1 (Caddy 같은 리버스 프록시 뒤에 둠)
const HOST = process.env.HOST || '127.0.0.1';
const DASH_USER = process.env.DASHBOARD_USER || 'admin';
const DASH_PASSWORD = process.env.DASHBOARD_PASSWORD || '';
const TRUST_PROXY = process.env.TRUST_PROXY === '1'; // 프록시가 넘겨주는 X-Forwarded-For 로 접속 IP 판단
const IS_LOOPBACK = ['127.0.0.1', 'localhost', '::1'].includes(HOST);
const BASE_URL = MODE === 'mock' ? 'https://mockapi.kiwoom.com' : 'https://api.kiwoom.com';

if (!APP_KEY || !SECRET_KEY) {
  console.error('[오류] .env 파일에 KIWOOM_APP_KEY / KIWOOM_SECRET_KEY 를 설정하세요. (.env.example 참고)');
  process.exit(1);
}
// 계좌 정보가 그대로 보이는 화면이라, 외부에서 접근 가능한 주소로 열 때는 비밀번호를 반드시 요구한다
if (!IS_LOOPBACK && !DASH_PASSWORD) {
  console.error(`[오류] HOST=${HOST} 로 외부에 열려면 .env 에 DASHBOARD_PASSWORD 를 설정하세요.`);
  process.exit(1);
}
if (DASH_PASSWORD && DASH_PASSWORD.length < 12) {
  console.error('[오류] DASHBOARD_PASSWORD 는 12자 이상으로 정하세요.');
  process.exit(1);
}

// ---------- 토큰 관리 ----------
let tokenCache = { token: null, expiresAt: 0 };

// ---------- 긴급 차단 ----------
// 켜지면 키움 API 호출(토큰 발급 포함)과 주문·챗봇을 모두 막는다. 서버를 재시작하면 풀린다.
let lockdown = null; // { at, ip, revoked, revokeError }
class LockdownError extends Error {
  constructor() { super('긴급 차단 중이라 키움 API 를 호출하지 않습니다. 서버를 재시작하면 풀립니다.'); this.status = 423; }
}

// au10002 접근토큰폐기. 앱 키는 그대로이고 이 토큰만 무효가 된다
async function revokeToken(token, timeoutMs = 5000) {
  const res = await fetch(`${BASE_URL}/oauth2/revoke`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json;charset=UTF-8', 'api-id': 'au10002', authorization: `Bearer ${token}` },
    body: JSON.stringify({ appkey: APP_KEY, secretkey: SECRET_KEY, token }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || (data.return_code !== undefined && Number(data.return_code) !== 0)) {
    throw new Error(`토큰 폐기 실패 (HTTP ${res.status}): ${data.return_msg || JSON.stringify(data)}`);
  }
  return data.return_msg || '폐기됨';
}

function parseKiwoomDate(s) {
  // "20261226153000" -> Date
  if (!s || s.length < 14) return null;
  const d = new Date(`${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}T${s.slice(8, 10)}:${s.slice(10, 12)}:${s.slice(12, 14)}+09:00`);
  return isNaN(d) ? null : d;
}

async function getToken(force = false) {
  if (lockdown) throw new LockdownError();
  if (!force && tokenCache.token && Date.now() < tokenCache.expiresAt - 60_000) return tokenCache.token;

  const res = await fetch(`${BASE_URL}/oauth2/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json;charset=UTF-8' },
    body: JSON.stringify({ grant_type: 'client_credentials', appkey: APP_KEY, secretkey: SECRET_KEY }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.token) {
    throw new Error(`토큰 발급 실패 (HTTP ${res.status}): ${data.return_msg || JSON.stringify(data)}`);
  }
  const exp = parseKiwoomDate(data.expires_dt);
  tokenCache = { token: data.token, expiresAt: exp ? exp.getTime() : Date.now() + 6 * 3600_000 };
  return tokenCache.token;
}

// ---------- TR 호출 (연속조회 지원) ----------
// TR 한 페이지 호출. 다음 페이지가 있으면 contYn='Y' 와 nextKey 를 돌려줌
async function callTrPage(endpoint, apiId, body, contYn = 'N', nextKey = '') {
  for (let attempt = 0; attempt < 2; attempt++) {
    const token = await getToken();
    const res = await fetch(`${BASE_URL}${endpoint}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json;charset=UTF-8',
        authorization: `Bearer ${token}`,
        'api-id': apiId,
        'cont-yn': contYn,
        'next-key': nextKey,
      },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || (data.return_code !== undefined && Number(data.return_code) !== 0)) {
      // 토큰 만료 등은 한 번 재발급 후 재시도
      if (attempt === 0 && (res.status === 401 || /token|토큰/i.test(data.return_msg || ''))) {
        tokenCache.token = null;
        continue;
      }
      const err = new Error(`${apiId} 조회 실패 (HTTP ${res.status}): ${data.return_msg || JSON.stringify(data)}`);
      err.returnCode = data.return_code; err.returnMsg = data.return_msg; err.httpStatus = res.status;
      throw err;
    }
    return { data, contYn: res.headers.get('cont-yn') || 'N', nextKey: res.headers.get('next-key') || '' };
  }
}

// 연속조회를 이어 붙여 한 번에 받음
// stop(list): true 를 반환하면 연속조회를 중단 (차트처럼 필요한 만큼만 받을 때)
async function callTr(endpoint, apiId, body, { listKey, maxPages = 20, stop } = {}) {
  let contYn = 'N';
  let nextKey = '';
  let first = null;
  const list = [];

  for (let page = 0; page < maxPages; page++) {
    const r = await callTrPage(endpoint, apiId, body, contYn, nextKey);
    if (!first) first = r.data;
    if (listKey && Array.isArray(r.data[listKey])) list.push(...r.data[listKey]);
    ({ contYn, nextKey } = r);
    if (contYn !== 'Y' || !listKey) break;
    if (stop && stop(list)) break;
  }
  if (listKey && first) first[listKey] = list;
  return first;
}

// ---------- 숫자 정리 ----------
// 키움 응답은 "000000012345", "+00012.34", "-0000500" 같은 문자열
const num = (v) => {
  if (v === undefined || v === null || v === '') return 0;
  const n = Number(String(v).replace(/,/g, '').trim());
  return Number.isFinite(n) ? n : 0;
};

async function getPortfolio() {
  // kt00018: 계좌평가잔고내역요청
  const bal = await callTr('/api/dostk/acnt', 'kt00018', { qry_tp: '1', dmst_stex_tp: 'KRX' }, { listKey: 'acnt_evlt_remn_indv_tot' });

  // kt00001: 예수금상세현황요청 (실패해도 잔고는 보여줌)
  let deposit = null;
  try {
    const dep = await callTr('/api/dostk/acnt', 'kt00001', { qry_tp: '3' });
    deposit = {
      cash: num(dep.entr),             // 예수금
      d1: num(dep.d1_entra),           // D+1 추정예수금
      d2: num(dep.d2_entra),           // D+2 추정예수금
      orderable: num(dep.ord_alow_amt), // 주문가능금액
      withdrawable: num(dep.pymn_alow_amt), // 출금가능금액
      krwForUs: num(dep.fc_stk_krw_repl_set_amt), // 해외주식 원화대용 설정금 (미국 주식 원화주문용으로 잡혀 국내 주문에 못 씀)
    };
  } catch (e) {
    console.warn('[경고] 예수금 조회 실패:', e.message);
  }

  const holdings = (bal.acnt_evlt_remn_indv_tot || []).map((h) => ({
    code: String(h.stk_cd || '').replace(/^A/, ''),
    name: (h.stk_nm || '').trim(),
    qty: num(h.rmnd_qty),
    sellableQty: num(h.trde_able_qty),
    avgPrice: num(h.pur_pric),
    curPrice: Math.abs(num(h.cur_prc)),
    prevClose: Math.abs(num(h.pred_close_pric)),
    buyAmount: num(h.pur_amt),
    evalAmount: num(h.evlt_amt),
    profit: num(h.evltv_prft),
    profitRate: num(h.prft_rt),
    weight: num(h.poss_rt),
  })).filter((h) => h.qty > 0);

  return {
    summary: {
      totalBuy: num(bal.tot_pur_amt),
      totalEval: num(bal.tot_evlt_amt),
      totalProfit: num(bal.tot_evlt_pl),
      totalRate: num(bal.tot_prft_rt),
      estimatedAsset: num(bal.prsm_dpst_aset_amt),
    },
    deposit,
    holdings,
  };
}

async function getUsPortfolio() {
  // ust21070: 미국주식 원장잔고확인 (거래소/종목 미입력 시 전체)
  const bal = await callTr('/api/us/acnt', 'ust21070', { stex_tp: '', stk_cd: '' }, { listKey: 'result_list' });

  // ust21110: 해외주식 예수금 (실패해도 잔고는 보여줌)
  let deposit = null;
  try {
    const dep = await callTr('/api/us/acnt', 'ust21110', {});
    const usd = (dep.result_list || []).find((r) => r.crnc_code === 'USD') || {};
    deposit = {
      usd: num(usd.fc_entra),             // 외화예수금
      usdOrderable: num(usd.fc_ord_alowa), // 외화주문가능금액
      usdWithdrawable: num(usd.fc_pymn_alowa), // 외화출금가능금액
    };
  } catch (e) {
    console.warn('[경고] 해외 예수금 조회 실패:', e.message);
  }

  // ust21160: 미국주식 예수금 상세 — 결제일(D0~D4)별 정산 예정과 원화 환산 인출가능금
  let settlement = null;
  try {
    const r = await callTr('/api/us/acnt', 'ust21160', {});
    settlement = {
      sellFxRate: num(r.usd_exch_rate),          // 매도환율(USD)
      krwOrderSet: num(r.krw_ord_set_amt),       // 해외원화주문설정금
      days: [0, 1, 2, 3, 4].map((i) => ({
        day: i,
        date: String(r[`d${i}_setl_dt`] || '').trim(),  // 국내 결제일 YYYYMMDD
        usdCash: num(r[`d${i}_usd_fx_entr`]),            // 그날 외화예수금(USD)
        usdSettle: num(r[`d${i}_usd_exct_amt`]),         // 해외정산금(+ 들어옴 / - 나감)
        usdBuy: num(r[`d${i}_usd_buy_excta`]),           // 매수정산금
        usdSell: num(r[`d${i}_usd_sell_excta`]),         // 매도정산금
        krwWithdrawable: num(r[`d${i}_won_conv_alow_ch`]), // 원화환산 추정 인출가능금
      })).filter((x) => x.date),
    };
  } catch (e) {
    console.warn('[경고] 미국 예수금 상세 조회 실패:', e.message);
  }

  // 결제 예정분이 모두 빠진 뒤 남는 달러 (마지막 결제일 기준 외화예수금)
  if (deposit && settlement?.days?.length) {
    deposit.usdAfterSettle = settlement.days.at(-1).usdCash;
    // 앞으로 빠져나갈 순 결제대금 (매수 정산 − 매도 정산)
    const net = settlement.days.filter((x) => x.day > 0).reduce((a, x) => a + x.usdSettle, 0);
    deposit.usdPendingBuy = Math.round(Math.max(0, -net) * 100) / 100;
  }

  const holdings = (bal.result_list || []).map((h) => ({
    code: String(h.stk_cd || '').trim(),
    name: (h.frgn_stk_nm || '').trim(),
    exchange: (h.stex_nm || '').trim(),
    currency: h.crnc_code || 'USD',
    // qty 는 '결제기준수량'이라 미결제(최근 매수) 분이 빠짐 → 보유수량(poss_qty) 사용
    qty: num(h.poss_qty) || num(h.qty),
    settledQty: num(h.qty),
    sellableQty: num(h.sell_alowq),
    avgPrice: num(h.frgn_stk_book_uv),
    curPrice: num(h.now_pric),
    buyAmount: num(h.frgn_stk_book_amt),
    evalAmount: num(h.evlt_amt),
    profit: num(h.pl_amt),
    profitRate: num(h.pl_rt),
    buyKrw: num(h.frgn_stk_book_amt_krw),
    evalKrw: num(h.evlt_amt_krw),
    profitKrw: num(h.pl_amt_krw),
    fxRate: num(h.exch_rate),
  })).filter((h) => h.qty > 0);

  return {
    summary: {
      currency: bal.crnc_code || 'USD',
      totalBuy: num(bal.tot_prch_amt),
      totalEval: num(bal.tot_evlt_amt),
      totalProfit: num(bal.tot_pl_amt),
      totalRate: num(bal.tot_pl_rt),
      todayProfit: num(bal.tdy_pl_amt),
      totalBuyKrw: num(bal.tot_prch_amt_krw),
      totalEvalKrw: num(bal.tot_evlt_amt_krw),
      totalProfitKrw: num(bal.tot_pl_amt_krw),
      fxRate: holdings[0]?.fxRate || 0,
    },
    deposit,
    settlement,
    holdings,
  };
}

async function getAll() {
  const [dom, us] = await Promise.allSettled([getPortfolio(), getUsPortfolio()]);
  if (dom.status === 'rejected' && us.status === 'rejected') throw dom.reason;

  const domestic = dom.status === 'fulfilled' ? dom.value : { error: dom.reason.message };
  const overseas = us.status === 'fulfilled' ? us.value : { error: us.reason.message };
  if (overseas.error) console.warn('[경고] 미국주식 조회 실패:', overseas.error);

  // 국내 + 미국(원화 환산) 합계
  const buy = (domestic.summary?.totalBuy || 0) + (overseas.summary?.totalBuyKrw || 0);
  const evl = (domestic.summary?.totalEval || 0) + (overseas.summary?.totalEvalKrw || 0);
  const pl = (domestic.summary?.totalProfit || 0) + (overseas.summary?.totalProfitKrw || 0);

  return {
    mode: MODE,
    fetchedAt: new Date().toISOString(),
    combined: { totalBuy: buy, totalEval: evl, totalProfit: pl, totalRate: buy ? (pl / buy) * 100 : 0 },
    domestic,
    us: overseas,
  };
}

// ---------- 차트 ----------
// period: D(일봉) W(주봉) M(월봉) m5(5분봉)
// 이동평균(최대 120봉) 계산용으로 화면 표시 기간보다 앞쪽 데이터를 더 받아옴
const CHART_LOOKBACK_DAYS = { D: 400, W: 365 * 5, M: 365 * 20, m5: 3 };

const ymd = (d) => d.toISOString().slice(0, 10).replace(/-/g, '');
const kstToday = () => new Date(Date.now() + 9 * 3600_000); // toISOString 이 KST 날짜가 되도록
const daysAgo = (n) => ymd(new Date(kstToday().getTime() - n * 86400_000));
const isoDate = (s) => `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
// "YYYYMMDDHHmmss" → 벽시계 시간을 그대로 보이도록 UTC 기준 unix 초
const wallClockSec = (s) => Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8), +s.slice(8, 10), +s.slice(10, 12)) / 1000;

function toBars(rows, { timeKey, volKey }) {
  const bars = rows.map((r) => {
    const t = String(r[timeKey] || '');
    return {
      time: t.length >= 12 ? wallClockSec(t) : isoDate(t),
      open: Math.abs(num(r.open_pric)),
      high: Math.abs(num(r.high_pric)),
      low: Math.abs(num(r.low_pric)),
      close: Math.abs(num(r.cur_prc)),
      volume: num(r[volKey]),
    };
  }).filter((b) => b.close > 0 && String(b.time).length >= 8);
  // 오래된 순으로 정렬 + 중복 제거
  bars.sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : 0));
  return bars.filter((b, i) => i === 0 || b.time !== bars[i - 1].time);
}

async function getDomesticChart(code, period) {
  const from = daysAgo(CHART_LOOKBACK_DAYS[period]);
  const today = ymd(kstToday());
  const spec = {
    D: ['ka10081', 'stk_dt_pole_chart_qry', { base_dt: today, upd_stkpc_tp: '1' }, 'dt', 'trde_qty'],
    W: ['ka10082', 'stk_stk_pole_chart_qry', { base_dt: today, upd_stkpc_tp: '1' }, 'dt', 'trde_qty'],
    M: ['ka10083', 'stk_mth_pole_chart_qry', { base_dt: today, upd_stkpc_tp: '1' }, 'dt', 'trde_qty'],
    m5: ['ka10080', 'stk_min_pole_chart_qry', { tic_scope: '5', upd_stkpc_tp: '1', base_dt: today }, 'cntr_tm', 'trde_qty'],
  }[period];
  const [apiId, listKey, extra, timeKey, volKey] = spec;
  // 응답은 최신 → 과거 순. 가장 오래된 행이 from 보다 이전이면 그만 받음
  const data = await callTr('/api/dostk/chart', apiId, { stk_cd: code, ...extra }, {
    listKey, maxPages: 10,
    stop: (list) => list.length && String(list[list.length - 1][timeKey]).slice(0, 8) < from,
  });
  return { bars: toBars(data[listKey] || [], { timeKey, volKey }), currency: 'KRW' };
}

// 미국 종목의 거래소(ND/NY/NA) 캐시. 잔고 응답에는 "미국"만 나오므로 별도로 찾아야 함
const usExchangeCache = new Map();

// 키움 미국 종목코드는 대소문자를 구분한다 (예: 버크셔 해서웨이 B = "BRKb").
// 입력이 BRKB, brkb, BRK.B 처럼 와도 종목 목록에서 실제 코드를 찾아 돌려준다.
const usCodeKey = (code) => String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
let usCodeIndex = new Map(); // usCodeKey → 실제 코드
async function resolveUsCode(code) {
  code = String(code || '').trim();
  if (usExchangeCache.has(code)) return code;
  try { await getMaster(); } catch { return code; }
  if (usExchangeCache.has(code)) return code;
  return usCodeIndex.get(usCodeKey(code)) || code;
}

async function findUsExchange(code) {
  if (usExchangeCache.has(code)) return usExchangeCache.get(code);
  // 1) 종목 조회 TR 로 거래소 확인
  for (const stex of ['', 'ND', 'NY', 'NA']) {
    try {
      const info = await callTr('/api/us/stkinfo', 'usa10100', { stex_tp: stex, stk_cd: code });
      if (info?.stex_tp && ['ND', 'NY', 'NA'].includes(info.stex_tp)) {
        usExchangeCache.set(code, info.stex_tp);
        return info.stex_tp;
      }
    } catch { /* 다음 거래소로 시도 */ }
  }
  return null;
}

async function getUsChart(code, period) {
  const from = daysAgo(CHART_LOOKBACK_DAYS[period]);
  const spec = {
    D: ['usa06012', {}, 'dt', 'acc_trde_qty'],
    W: ['usa06013', {}, 'dt', 'acc_trde_qty'],
    M: ['usa06014', {}, 'dt', 'acc_trde_qty'],
    m5: ['usa06011', { tic_scope: '5' }, 'cntr_tm', 'trde_qty'],
  }[period];
  const [apiId, extra, timeKey, volKey] = spec;

  // strt_dt 는 이름과 달리 '기준일자': 이 날짜부터 과거 방향으로 100건씩 내려줌 (실계좌 확인)
  const fetchWith = (stex) => callTr('/api/us/chart', apiId, {
    stex_tp: stex, stk_cd: code, strt_dt: ymd(kstToday()), upd_stkpc_tp: '1', exrt_appl_tp: '0', ...extra,
  }, {
    listKey: 'result_list', maxPages: 10,
    stop: (list) => list.length && String(list[list.length - 1][timeKey]).slice(0, 8) < from,
  });

  const stex = await findUsExchange(code);
  // 찾은 거래소를 먼저, 데이터가 없으면 나머지 거래소도 시도
  const candidates = [...new Set([stex, 'ND', 'NY', 'NA'].filter(Boolean))];
  let lastErr = null;
  for (const s of candidates) {
    try {
      const data = await fetchWith(s);
      const bars = toBars(data.result_list || [], { timeKey, volKey });
      if (bars.length) {
        usExchangeCache.set(code, s);
        return { bars, currency: 'USD', exchange: s };
      }
    } catch (e) { lastErr = e; }
  }
  if (lastErr) throw lastErr;
  return { bars: [], currency: 'USD', exchange: stex };
}

// 같은 종목/주기를 짧은 시간에 반복 조회하지 않도록 1분 캐시
const chartCache = new Map();
async function getChart(market, code, period) {
  if (market === 'us') code = await resolveUsCode(code);
  const key = `${market}:${code}:${period}`;
  const hit = chartCache.get(key);
  if (hit && Date.now() - hit.at < 60_000) return hit.data;
  const data = market === 'us' ? await getUsChart(code, period) : await getDomesticChart(code, period);
  chartCache.set(key, { at: Date.now(), data });
  return data;
}

// ---------- 관심종목 ----------
// 그룹 목록/종목코드만 주는 TR 이라 시세는 별도 조회
async function getDomesticWatch() {
  const g = await callTr('/api/dostk/watchlist', 'ka01300', {});
  const groups = [];
  for (const grp of g.nofi || []) {
    const det = await callTr('/api/dostk/watchlist', 'ka01301', { arn_grp_id: grp.gcod });
    groups.push({ id: grp.gcod, name: (grp.name || '').trim(), codes: (det.nofj || []).map((x) => String(x.cod2 || '').trim()).filter(Boolean) });
  }

  // ka10095: 여러 종목을 '|' 로 묶어 한 번에 시세 조회
  const all = [...new Set(groups.flatMap((x) => x.codes))];
  const quotes = new Map();
  for (let i = 0; i < all.length; i += 50) {
    const q = await callTr('/api/dostk/stkinfo', 'ka10095', { stk_cd: all.slice(i, i + 50).join('|') });
    for (const r of q.atn_stk_infr || []) {
      quotes.set(String(r.stk_cd).replace(/^A/, ''), {
        code: String(r.stk_cd).replace(/^A/, ''),
        name: (r.stk_nm || '').trim(),
        curPrice: Math.abs(num(r.cur_prc)),
        change: num(r.pred_pre),
        changeRate: num(r.flu_rt),
        volume: num(r.trde_qty),
        open: Math.abs(num(r.open_pric)),
        high: Math.abs(num(r.high_pric)),
        low: Math.abs(num(r.low_pric)),
      });
    }
  }
  return groups.map((x) => ({ id: x.id, name: x.name, items: x.codes.map((c) => quotes.get(c) || { code: c, name: '', curPrice: 0, change: 0, changeRate: 0, volume: 0 }) }));
}

async function getUsWatch() {
  const g = await callTr('/api/us/watchlist', 'usa20200', {});
  const groups = [];
  for (const grp of g.nofi || []) {
    const det = await callTr('/api/us/watchlist', 'usa20201', { arn_grp_id: grp.gcod });
    const items = (det.nofj || []).map((x) => ({ code: String(x.cod2 || '').trim(), stex: x.stex_tp })).filter((x) => x.code);
    items.forEach((x) => { if (['ND', 'NY', 'NA'].includes(x.stex)) usExchangeCache.set(x.code, x.stex); }); // 차트 조회 시 재사용
    groups.push({ id: grp.gcod, name: (grp.name || '').trim(), items });
  }

  // usa20100: 종목별 현재가 (미국 조회 TR 은 초당 5회 제한이라 순차 호출)
  const quotes = new Map();
  for (const { code, stex } of groups.flatMap((x) => x.items)) {
    if (quotes.has(code)) continue;
    try {
      const r = await callTr('/api/us/mrkcond', 'usa20100', { stex_tp: stex, stk_cd: code });
      quotes.set(code, {
        code, exchange: stex,
        name: (r.stk_nm || '').trim(),
        curPrice: Math.abs(num(r.cur_prc)),
        change: num(r.pred_pre),
        changeRate: num(r.flu_rt),
        volume: num(r.acc_trde_qty),
        high52: Math.abs(num(r['52wk_hgst_pric'])),
        low52: Math.abs(num(r['52wk_lwst_pric'])),
        fromHigh52: num(r['52wk_hgst_pric_pre_rt']),
      });
    } catch (e) {
      quotes.set(code, { code, exchange: stex, name: '', curPrice: 0, change: 0, changeRate: 0, volume: 0, error: e.message });
    }
    await new Promise((r) => setTimeout(r, 220));
  }
  return groups.map((x) => ({ id: x.id, name: x.name, items: x.items.map((i) => quotes.get(i.code)) }));
}

// 자동 갱신이 잦아도 호출 제한에 걸리지 않도록 20초 캐시
let watchCache = { at: 0, data: null };
async function getWatchlist() {
  if (watchCache.data && Date.now() - watchCache.at < 20_000) return watchCache.data;
  const [dom, us] = await Promise.allSettled([getDomesticWatch(), getUsWatch()]);
  const data = {
    dom: dom.status === 'fulfilled' ? { groups: dom.value } : { error: dom.reason.message, groups: [] },
    us: us.status === 'fulfilled' ? { groups: us.value } : { error: us.reason.message, groups: [] },
  };
  if (dom.status === 'fulfilled' || us.status === 'fulfilled') watchCache = { at: Date.now(), data };
  return data;
}

// ---------- 종목 순위 (페이지 방식) ----------
// tab: kospi | kosdaq | us(미국 주식) | usetf(미국 ETF)
// by : vol(거래량) | amt(거래대금) | up(상승률) | down(하락률)
const RANK_TABS = ['kospi', 'kosdaq', 'us', 'usetf'];
const RANK_BY = ['vol', 'amt', 'up', 'down'];
const RANK_MAX_ROWS = 3000; // 안전장치: 한 순위표에서 이어 받을 최대 행 수

const cleanDomCode = (c) => String(c || '').replace(/^A/, '').replace(/_.*$/, '');
const rememberUsExchange = (x) => { if (['ND', 'NY', 'NA'].includes(x.stex_tp)) usExchangeCache.set(String(x.stk_cd).trim(), x.stex_tp); };

// 탭 + 기준 → 어떤 TR 을 어떤 조건으로 부를지
function rankSpec(tab, by) {
  const dom = tab === 'kospi' || tab === 'kosdaq';
  const etf = tab === 'usetf';
  if (dom) {
    const mrkt_tp = tab === 'kospi' ? '001' : '101';
    if (by === 'up' || by === 'down') {
      // ka10027: 전일대비등락률상위 (한 번에 200건)
      return {
        ep: '/api/dostk/rkinfo', id: 'ka10027', listKey: 'pred_pre_flu_rt_upper',
        body: { mrkt_tp, sort_tp: by === 'up' ? '1' : '3', trde_qty_cnd: '0000', stk_cnd: '0', crd_cnd: '0', updown_incls: '1', pric_cnd: '0', trde_prica_cnd: '0', stex_tp: '1' },
        map: (x) => ({ code: cleanDomCode(x.stk_cd), name: (x.stk_nm || '').trim(), curPrice: Math.abs(num(x.cur_prc)), change: num(x.pred_pre), changeRate: num(x.flu_rt), volume: num(x.now_trde_qty), amount: null, volRatio: null }),
      };
    }
    // ka10030: 당일거래량상위 (한 번에 100건)
    return {
      ep: '/api/dostk/rkinfo', id: 'ka10030', listKey: 'tdy_trde_qty_upper',
      body: { mrkt_tp, sort_tp: by === 'amt' ? '3' : '1', mang_stk_incls: '0', crd_tp: '0', trde_qty_tp: '0', pric_tp: '0', trde_prica_tp: '0', mrkt_open_tp: '0', stex_tp: '1' },
      map: (x) => ({ code: cleanDomCode(x.stk_cd), name: (x.stk_nm || '').trim(), curPrice: Math.abs(num(x.cur_prc)), change: num(x.pred_pre), changeRate: num(x.flu_rt), volume: num(x.trde_qty), amount: num(x.trde_amt) * 1_000_000, volRatio: null }),
    };
  }
  const base = { stex_tp: '0', trde_qty_tp: '0', stk_cnd: '0', pric_cnd: '0', trde_prica_cnd: '0' };
  const kind = etf ? { etf_cat1: '', etf_cat2: '' } : { inds_cd: '000', stk_tp: '1' };
  const usCommon = (x) => ({ code: String(x.stk_cd || '').trim(), name: (x.stk_nm || '').trim(), exchange: x.stex_tp, curPrice: Math.abs(num(x.cur_prc)), change: num(x.pred_pre), changeRate: num(x.flu_rt) });
  if (by === 'up' || by === 'down') {
    // usa20910(주식) / usa20911(ETF): 전일대비 등락률상위 (한 번에 25건)
    return {
      ep: '/api/us/rkinfo', id: etf ? 'usa20911' : 'usa20910', listKey: 'result_list',
      body: { ...base, ...kind, ...(etf ? {} : { inds_cls_tp: '0' }), sort_tp: by === 'up' ? '1' : '4' },
      map: (x) => { rememberUsExchange(x); return { ...usCommon(x), volume: num(x.trde_qty), amount: null, volRatio: null }; },
    };
  }
  if (by === 'amt') {
    // usa20540(주식) / usa20541(ETF): 당일 거래대금 상위
    // (usa20530 의 qry_tp=1 은 실제로 무시되고 거래량 순으로 와서 전용 TR 사용 — 실계좌 확인)
    return {
      ep: '/api/us/rkinfo', id: etf ? 'usa20541' : 'usa20540', listKey: 'result_list',
      body: { ...base, ...kind },
      map: (x) => {
        rememberUsExchange(x);
        const vol = num(x.acc_trde_qty), prev = num(x.pred_trde_qty);
        return { ...usCommon(x), volume: vol, amount: num(x.trde_prica) * 1000, volRatio: prev ? (vol / prev - 1) * 100 : null };
      },
    };
  }
  // usa20530(주식) / usa20531(ETF): 당일 거래량 상위 (한 번에 20건)
  return {
    ep: '/api/us/rkinfo', id: etf ? 'usa20531' : 'usa20530', listKey: 'result_list',
    body: { ...base, ...kind, qry_tp: '0' },
    map: (x) => { rememberUsExchange(x); return { ...usCommon(x), volume: num(x.acc_trde_qty), amount: num(x.trde_prica) * 1000, volRatio: num(x.pred_rt) }; },
  };
}

// 순위표별로 지금까지 받은 행 + 다음 페이지 키를 보관하고, 요청한 페이지까지만 이어서 받음
const rankSessions = new Map(); // key → { rows, contYn, nextKey, done, at, busy }
const RANK_TTL = 60_000;

async function getRankingPage(tab, by, page, size) {
  const key = `${tab}:${by}`;
  let s = rankSessions.get(key);
  if (!s || Date.now() - s.at > RANK_TTL) {
    s = { rows: [], contYn: 'N', nextKey: '', done: false, at: Date.now(), busy: null };
    rankSessions.set(key, s);
  }
  const need = Math.min(page * size, RANK_MAX_ROWS);
  const spec = rankSpec(tab, by);

  // 같은 순위표를 동시에 요청해도 한 번만 이어 받도록 직렬화
  while (s.busy) await s.busy;
  if (s.rows.length < need && !s.done) {
    s.busy = (async () => {
      while (s.rows.length < need && !s.done) {
        const r = await callTrPage(spec.ep, spec.id, spec.body, s.rows.length ? s.contYn : 'N', s.rows.length ? s.nextKey : '');
        const list = r.data[spec.listKey] || [];
        s.rows.push(...list.map(spec.map));
        s.contYn = r.contYn; s.nextKey = r.nextKey;
        if (r.contYn !== 'Y' || !list.length || s.rows.length >= RANK_MAX_ROWS) s.done = true;
      }
    })();
    try { await s.busy; } finally { s.busy = null; }
  }

  const start = (page - 1) * size;
  const items = s.rows.slice(start, start + size).map((x, i) => ({ ...x, rank: start + i + 1 }));
  return {
    tab, by, page, size, items,
    hasMore: s.rows.length > start + size || !s.done,
    loaded: s.rows.length,
    done: s.done,
    fetchedAt: new Date(s.at).toISOString(),
  };
}

// ---------- 종목 검색 ----------
// 키움에는 이름 검색 API 가 없어서 전체 종목 목록(국내 ka10099, 미국 usa10099)을 받아 서버에서 검색
const CHO = 'ㄱㄲㄴㄷㄸㄹㅁㅂㅃㅅㅆㅇㅈㅉㅊㅋㅌㅍㅎ';
const toChosung = (s) => [...s].map((ch) => {
  const c = ch.charCodeAt(0) - 0xac00;
  return c >= 0 && c < 11172 ? CHO[Math.floor(c / 588)] : ch;
}).join('');
const normalize = (s) => String(s || '').toLowerCase().replace(/\s+/g, '');
const isAllJamo = (s) => /^[ㄱ-ㅎ]+$/.test(s);

let master = { at: 0, items: null, loading: null };
const MASTER_TTL = 24 * 3600_000;

async function loadMaster() {
  const [kospi, kosdaq, us] = await Promise.all([
    callTr('/api/dostk/stkinfo', 'ka10099', { mrkt_tp: '0' }, { listKey: 'list' }),
    callTr('/api/dostk/stkinfo', 'ka10099', { mrkt_tp: '10' }, { listKey: 'list' }),
    callTr('/api/us/stkinfo', 'usa10099', { stex_tp: '%' }, { listKey: 'list' }),
  ]);
  const dom = (list, marketName) => (list || []).map((x) => {
    const name = (x.name || '').trim();
    return { market: 'dom', code: String(x.code || '').trim(), name, marketName, sector: (x.upName || '').trim(),
      _n: normalize(name), _c: toChosung(normalize(name)) };
  });
  const usItems = (us.list || []).map((x) => {
    const name = (x.stk_nm || '').trim(), ename = (x.stk_enm || '').trim();
    if (['ND', 'NY', 'NA'].includes(x.stex_tp)) usExchangeCache.set(String(x.stk_cd).trim(), x.stex_tp);
    return { market: 'us', code: String(x.stk_cd || '').trim(), name, ename, exchange: x.stex_tp, marketName: (x.mkgb || '').trim(),
      sector: (x.upgb || '').trim(), isEtf: x.isEtf === 'Y', _n: normalize(name), _e: normalize(ename), _c: toChosung(normalize(name)) };
  });
  // usa10099 응답에 같은 종목이 중복으로 오는 경우가 있어 시장+코드로 중복 제거
  const index = new Map();
  for (const it of usItems) {
    const k = usCodeKey(it.code);
    // 대소문자만 다른 코드가 겹치면 전부 대문자인 쪽을 우선 (나머지는 정확한 코드로만 조회)
    if (it.code && (!index.has(k) || it.code === it.code.toUpperCase())) index.set(k, it.code);
  }
  usCodeIndex = index;
  const seen = new Set();
  return [...dom(kospi.list, '코스피'), ...dom(kosdaq.list, '코스닥'), ...usItems].filter((x) => {
    const k = `${x.market}:${x.code}`;
    if (!x.code || seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

async function getMaster() {
  if (master.items && Date.now() - master.at < MASTER_TTL) return master.items;
  if (!master.loading) {
    master.loading = loadMaster()
      .then((items) => { master = { at: Date.now(), items, loading: null }; return items; })
      .catch((e) => { master.loading = null; throw e; });
  }
  return master.loading;
}

function scoreItem(it, q, jamo) {
  const code = it.code.toLowerCase();
  if (code === q) return 1000;
  if (it._n === q) return 950;
  let s = 0;
  if (code.startsWith(q)) s = Math.max(s, 700);
  if (it._n.startsWith(q)) s = Math.max(s, 650);
  if (it._e && it._e.startsWith(q)) s = Math.max(s, 600);
  if (jamo && it._c.startsWith(q)) s = Math.max(s, 620);
  if (!s) {
    if (it._n.includes(q)) s = 400;
    else if (it._e && it._e.includes(q)) s = 350;
    else if (jamo && it._c.includes(q)) s = 330;
    else if (q.length >= 2 && code.includes(q)) s = 300;
  }
  return s;
}

async function searchStocks(query, limit = 30) {
  const q = normalize(query);
  if (!q) return [];
  const items = await getMaster();
  const jamo = isAllJamo(q);
  const scored = [];
  for (const it of items) {
    const s = scoreItem(it, q, jamo);
    if (s) scored.push([s - Math.min(it.name.length, 40) * 0.5, it]); // 같은 점수면 짧은 이름 우선
  }
  scored.sort((a, b) => b[0] - a[0]);
  return scored.slice(0, limit).map(([, it]) => {
    const { _n, _e, _c, ...rest } = it;
    return rest;
  });
}

// 종목 하나의 현재가
async function getQuote(market, code) {
  if (market === 'us') {
    code = await resolveUsCode(code);
    const stex = usExchangeCache.get(code) || await findUsExchange(code) || 'ND';
    const r = await callTr('/api/us/mrkcond', 'usa20100', { stex_tp: stex, stk_cd: code });
    return {
      market, code, exchange: stex, name: (r.stk_nm || '').trim(), ename: (r.stk_enm || '').trim(),
      curPrice: Math.abs(num(r.cur_prc)), change: num(r.pred_pre), changeRate: num(r.flu_rt), volume: num(r.acc_trde_qty),
      open: Math.abs(num(r.open_pric)), high: Math.abs(num(r.high_pric)), low: Math.abs(num(r.low_pric)),
      high52: Math.abs(num(r['52wk_hgst_pric'])), low52: Math.abs(num(r['52wk_lwst_pric'])), marketCap: num(r.mac) * 1000, // 천USD → USD
    };
  }
  const r = await callTr('/api/dostk/stkinfo', 'ka10095', { stk_cd: code });
  const x = (r.atn_stk_infr || [])[0];
  if (!x) throw new Error('시세를 찾을 수 없습니다.');
  return {
    market, code, name: (x.stk_nm || '').trim(),
    curPrice: Math.abs(num(x.cur_prc)), change: num(x.pred_pre), changeRate: num(x.flu_rt), volume: num(x.trde_qty),
    open: Math.abs(num(x.open_pric)), high: Math.abs(num(x.high_pric)), low: Math.abs(num(x.low_pric)),
    marketCap: num(x.mac) * 100_000_000, // 억원 → 원
  };
}

// 국내 종목의 기본 지표 (ka10001). 시세와 따로 조회해 주문·자동매매의 시세 조회를 늦추지 않는다.
// 외부 업체가 계산한 값으로 주 1회나 실적 발표 때 갱신된다. 적자면 per 이 비고, ETF·우선주는 모두 빈다 (실계좌 확인)
// 미국 종목은 키움 API 에 이 값이 없어(문서와 usa20100 등 실제 응답 모두 확인) SEC 공시로 계산한다 (sec.js)
const fundCache = new Map(); // code -> { at, data }
const FUND_MS = 10 * 60_000;
async function getFundamentals(code) {
  const hit = fundCache.get(code);
  if (hit && Date.now() - hit.at < FUND_MS) return hit.data;
  const r = await callTr('/api/dostk/stkinfo', 'ka10001', { stk_cd: code });
  const val = (v) => (String(v ?? '').trim() === '' ? null : num(v));
  const data = { per: val(r.per), pbr: val(r.pbr), roe: val(r.roe), eps: val(r.eps), bps: val(r.bps) };
  if (fundCache.size > 500) fundCache.clear();
  fundCache.set(code, { at: Date.now(), data });
  return data;
}

const sec = new SecFundamentals({ contact: process.env.SEC_CONTACT });
const getUsFundamentals = (quote) => sec.get(quote.code, quote, { isEtf: !!master.items?.find((x) => x.market === 'us' && x.code === quote.code)?.isEtf });

// 챗봇용 시세: 기본 지표도 붙인다. 지표를 못 받아도 시세는 답한다
async function getQuoteWithFundamentals(market, code) {
  const failed = (e) => ({ error: e.message });
  if (market === 'us') {
    const quote = await getQuote(market, code);
    return { ...quote, fundamentals: await getUsFundamentals(quote).catch(failed) };
  }
  const [quote, fundamentals] = await Promise.all([getQuote(market, code), getFundamentals(code).catch(failed)]);
  return { ...quote, fundamentals };
}

// ---------- HTTP 서버 ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };
const PUBLIC_DIR = path.join(__dirname, 'public');

// ---------- 접속 비밀번호 (HTTP Basic 인증) ----------
// DASHBOARD_PASSWORD 가 있으면 모든 요청에 아이디/비밀번호를 요구한다. 반드시 HTTPS(Caddy) 뒤에서 쓸 것.
const sha = (v) => crypto.createHash('sha256').update(String(v)).digest();
const USER_HASH = sha(DASH_USER), PASS_HASH = sha(DASH_PASSWORD);
const failures = new Map(); // ip -> { count, first, blockedUntil }
const FAIL_LIMIT = 10, FAIL_WINDOW = 10 * 60_000, BLOCK_MS = 15 * 60_000;

function clientIp(req) {
  if (TRUST_PROXY) {
    const xf = String(req.headers['x-forwarded-for'] || '').split(',').map((x) => x.trim()).filter(Boolean);
    if (xf.length) return xf[xf.length - 1]; // 우리 프록시가 마지막에 덧붙인 값
  }
  return req.socket.remoteAddress || '';
}

function checkAuth(req, res) {
  if (!DASH_PASSWORD) return true;
  const ip = clientIp(req);
  const now = Date.now();
  const f = failures.get(ip);
  if (f?.blockedUntil > now) {
    res.writeHead(429, { 'Content-Type': 'text/plain; charset=utf-8', 'Retry-After': String(Math.ceil((f.blockedUntil - now) / 1000)) });
    res.end('로그인 실패가 많아 잠시 차단되었습니다. 나중에 다시 시도하세요.');
    return false;
  }
  const m = /^Basic (.+)$/i.exec(req.headers.authorization || '');
  if (m) {
    const dec = Buffer.from(m[1], 'base64').toString('utf8');
    const i = dec.indexOf(':');
    const okUser = crypto.timingSafeEqual(sha(dec.slice(0, i)), USER_HASH);
    const okPass = crypto.timingSafeEqual(sha(dec.slice(i + 1)), PASS_HASH);
    if (i >= 0 && okUser && okPass) { failures.delete(ip); return true; }
    const cur = f && now - f.first < FAIL_WINDOW ? f : { count: 0, first: now };
    cur.count++;
    if (cur.count >= FAIL_LIMIT) { cur.blockedUntil = now + BLOCK_MS; console.warn(`[경고] 로그인 ${cur.count}회 실패로 ${ip} 15분 차단`); }
    failures.set(ip, cur);
  }
  res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="stock-manager", charset="UTF-8"', 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('로그인이 필요합니다.');
  return false;
}
setInterval(() => { const now = Date.now(); for (const [k, v] of failures) if (now - v.first > FAIL_WINDOW && !(v.blockedUntil > now)) failures.delete(k); }, 60_000).unref();

// 챗봇/주문 확인용 계좌 조회 (15초 캐시)
let pfCache = { at: 0, data: null };
async function getPortfolioCached() {
  if (pfCache.data && Date.now() - pfCache.at < 15_000) return pfCache.data;
  const data = await getAll();
  pfCache = { at: Date.now(), data };
  return data;
}

// ---------- 장 운영 상태 ----------
const marketClock = new MarketClock({ getChart });
let marketCache = { at: 0, data: null };
async function getMarketStatus() {
  if (marketCache.data && Date.now() - marketCache.at < 30_000) return marketCache.data;
  const data = await marketClock.status();
  marketCache = { at: Date.now(), data };
  return data;
}

// ---------- 주문 ----------
const orders = new OrderService({ callTr, getQuote, getPortfolio: getPortfolioCached, findUsExchange, getMarketStatus, mode: MODE });
if (orders.enabled && !DASH_PASSWORD) console.warn('[경고] 주문이 켜져 있는데 DASHBOARD_PASSWORD 가 없습니다. 서버에 올릴 때는 꼭 설정하세요.');
const orderHits = [];

async function handleOrder(req, res, url) {
  const json = (status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };
  try {
    if (req.method === 'GET') {
      if (url.pathname === '/api/order/status') return json(200, orders.status());
      if (url.pathname === '/api/order/today') {
        if (!orders.enabled) return json(200, { items: [], others: [] });
        const r = await orders.todayWithStatus({ fresh: url.searchParams.get('fresh') === '1' });
        return json(200, { ...attachMemos(r), errors: r.errors });
      }
      if (url.pathname === '/api/order/past' && url.searchParams.get('fresh') === '1') journal.clearCache();
      if (url.pathname === '/api/order/past') return json(200, publicOrders(await journal.pastOrders(url.searchParams.get('page'))));
      return json(404, { error: '없는 주소입니다.' });
    }
    if (req.method !== 'POST') return json(405, { error: '허용되지 않은 메서드입니다.' });
    // 다른 사이트가 브라우저를 통해 몰래 보내지 못하도록: 같은 출처의 JSON 요청만
    const origin = req.headers.origin;
    if (origin && origin !== `http://${req.headers.host}` && origin !== `https://${req.headers.host}`) return json(403, { error: '허용되지 않은 요청입니다.' });
    if (!/^application\/json/.test(req.headers['content-type'] || '')) return json(415, { error: 'JSON 요청만 받습니다.' });
    const now = Date.now();
    while (orderHits.length && now - orderHits[0] > 60_000) orderHits.shift();
    if (orderHits.length >= 30) return json(429, { error: '요청이 너무 잦습니다. 잠시 후 다시 시도하세요.' });
    orderHits.push(now);

    let raw = '';
    for await (const chunk of req) { raw += chunk; if (raw.length > 4000) return json(413, { error: '요청이 너무 큽니다.' }); }
    let body;
    try { body = JSON.parse(raw || '{}'); } catch { return json(400, { error: '잘못된 요청입니다.' }); }
    const meta = { ip: clientIp(req) };
    if (url.pathname === '/api/order/preview') return json(200, await orders.preview(body));
    if (url.pathname === '/api/order/place') {
      const r = await orders.place(body, meta);
      pfCache = { at: 0, data: null }; // 잔고가 바뀌었을 수 있음
      journal.clearCache();
      // 메모는 주문이 접수된 뒤에 저장. 실패해도 주문 결과는 그대로 알림
      try {
        const row = orders.todayOrders().find((x) => x.ok && x.market === r.order.market && x.ordNo === r.ordNo);
        r.memo = memos.addForPlacedOrder({ ...r.order, ordNo: r.ordNo, orderTs: row?.ts }, body.memo);
      } catch (e) {
        console.error('[오류] 메모 저장:', e.message);
        r.memoError = '주문은 접수됐지만 메모를 저장하지 못했습니다.';
      }
      return json(200, r);
    }
    if (url.pathname === '/api/order/cancel') return json(200, await orders.cancel(body, meta));
    if (url.pathname === '/api/order/modify') {
      const r = await orders.modify(body, meta);
      pfCache = { at: 0, data: null };
      return json(200, r);
    }
    return json(404, { error: '없는 주소입니다.' });
  } catch (e) {
    if (!(e instanceof OrderError)) console.error('[오류] 주문:', e.message);
    return json(e.status || 500, { error: e.message });
  }
}

// ---------- 매매 메모 ----------
const memos = new MemoStore({ mode: MODE });
const memoHits = [];
const journal = new Journal({ callTr, memos, orders, getPortfolio: getPortfolioCached, markCancelled });
const publicOrders = (r) => ({ ...r, items: r.items.map((o) => ({ ...o, ip: undefined })) });

async function handleJournal(req, res, url) {
  const json = (status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };
  if (req.method !== 'GET') return json(405, { error: '허용되지 않은 메서드입니다.' });
  try {
    if (url.searchParams.get('fresh') === '1') journal.clearCache();
    if (url.pathname === '/api/journal/trades') return json(200, await journal.trades(url.searchParams.get('page')));
    if (url.pathname === '/api/journal/review') return json(200, await journal.review());
    if (url.pathname === '/api/journal/holdings') return json(200, await journal.holdings());
    return json(404, { error: '없는 주소입니다.' });
  } catch (e) {
    console.error('[오류] 매매 일지:', e.message);
    return json(502, { error: e.message });
  }
}

// 오늘 주문 목록에 메모 붙이기. 메모를 못 읽어도 주문 내역은 보여 준다
function attachMemos({ orders: own, others }) {
  try {
    return { items: memos.attach(own.map((o) => ({ ...o, orderTs: o.ts }))), others: memos.attach(others) };
  } catch (e) {
    console.error('[오류] 메모 읽기:', e.message);
    return { items: own, others };
  }
}

// 취소한 주문의 메모인지 표시 (일부 체결 뒤 취소했을 수도 있어 메모는 그대로 보여 줌)
function markCancelled(list) {
  const cancels = orders.readLog().filter((x) => x.type === 'cancel' && x.ok && x.mode === MODE);
  return list.map((m) => ({ ...m, cancelled: !!m.orderTs && cancels.some((c) => c.market === m.market && c.code === m.code && c.rootOrdNo === m.ordNo
    && c.ts >= m.orderTs && new Date(c.ts) - new Date(m.orderTs) < 24 * 3600_000) }));
}

// 주문을 번호로 찾아 가격·수량을 서버가 채움. 이 앱의 지난 주문은 orderTs, 밖에서 낸 지난 주문은 orderDate 로 찾고,
// 둘 다 없으면 오늘 주문(이 앱 먼저, 그다음 영웅문 등)에서 찾음
async function findOrderForMemo({ market, ordNo: no, orderTs, orderDate }) {
  const ordNo = String(no);
  if (orderDate && !orderTs) {
    const past = await journal.findOrder(market, ordNo, String(orderDate));
    if (!past) throw new MemoError('주문을 찾을 수 없습니다. 종목 메모로 남겨 주세요.', 404);
    return { ...past, price: past.price || past.fillPrice };
  }
  const own = (orderTs ? [...orders.todayOrders(), ...orders.pastOrders()] : orders.todayOrders())
    .find((x) => x.ok && x.market === market && x.chain.includes(ordNo) && (!orderTs || x.ts === orderTs));
  if (own) return { ...own, orderTs: own.ts };
  const o = orders.enabled && !orderTs ? (await orders.todayWithStatus()).others.find((x) => x.market === market && x.ordNo === ordNo) : null;
  if (!o) throw new MemoError('주문을 찾을 수 없습니다. 종목 메모로 남겨 주세요.', 404);
  return { ...o, priceType: undefined, price: o.orderPrice || o.fillPrice, qty: o.ordQty };
}

async function handleMemos(req, res, url) {
  const json = (status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };
  try {
    if (req.method === 'GET') {
      if (url.pathname !== '/api/memos') return json(404, { error: '없는 주소입니다.' });
      return json(200, { items: markCancelled(memos.forStock(url.searchParams.get('market'), url.searchParams.get('code'))) });
    }
    if (req.method !== 'POST') return json(405, { error: '허용되지 않은 메서드입니다.' });
    const origin = req.headers.origin;
    if (origin && origin !== `http://${req.headers.host}` && origin !== `https://${req.headers.host}`) return json(403, { error: '허용되지 않은 요청입니다.' });
    if (!/^application\/json/.test(req.headers['content-type'] || '')) return json(415, { error: 'JSON 요청만 받습니다.' });
    const now = Date.now();
    while (memoHits.length && now - memoHits[0] > 60_000) memoHits.shift();
    if (memoHits.length >= 30) return json(429, { error: '요청이 너무 잦습니다. 잠시 후 다시 시도하세요.' });
    memoHits.push(now);
    let raw = '';
    for await (const chunk of req) { raw += chunk; if (raw.length > 4000) return json(413, { error: '요청이 너무 큽니다.' }); }
    let body;
    try { body = JSON.parse(raw); } catch {}
    if (!body || typeof body !== 'object') return json(400, { error: '잘못된 요청입니다.' });
    if (url.pathname === '/api/memos/note') return json(200, memos.addNote(body));
    if (url.pathname === '/api/memos/edit') return json(200, memos.edit(body));
    if (url.pathname !== '/api/memos') return json(404, { error: '없는 주소입니다.' });
    return json(200, body.ordNo ? memos.addForOrder(await findOrderForMemo(body), body.memo) : memos.addManual(body));
  } catch (e) {
    if (!(e instanceof MemoError)) console.error('[오류] 메모:', e.message);
    return json(e.status || 500, { error: e instanceof MemoError ? e.message : '메모를 처리하지 못했습니다: ' + e.message });
  }
}

// ---------- 자동매매 (1단계: 모의 실행) ----------
const autoTrader = new AutoTrader({ getQuote, getMarketStatus, isLocked: () => !!lockdown });
const autoHits = [];

async function handleAuto(req, res, url) {
  const json = (status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };
  try {
    if (req.method === 'GET') {
      if (url.pathname === '/api/auto') return json(200, { ...autoTrader.status(), log: autoTrader.recentLog(50) });
      return json(404, { error: '없는 주소입니다.' });
    }
    if (req.method !== 'POST') return json(405, { error: '허용되지 않은 메서드입니다.' });
    const origin = req.headers.origin;
    if (origin && origin !== `http://${req.headers.host}` && origin !== `https://${req.headers.host}`) return json(403, { error: '허용되지 않은 요청입니다.' });
    if (!/^application\/json/.test(req.headers['content-type'] || '')) return json(415, { error: 'JSON 요청만 받습니다.' });
    const now = Date.now();
    while (autoHits.length && now - autoHits[0] > 60_000) autoHits.shift();
    if (autoHits.length >= 30) return json(429, { error: '요청이 너무 잦습니다. 잠시 후 다시 시도하세요.' });
    autoHits.push(now);
    let raw = '';
    for await (const chunk of req) { raw += chunk; if (raw.length > 4000) return json(413, { error: '요청이 너무 큽니다.' }); }
    let body;
    try { body = JSON.parse(raw || '{}'); } catch { return json(400, { error: '잘못된 요청입니다.' }); }
    switch (url.pathname) {
      case '/api/auto/mode': return json(200, autoTrader.setMode(body.mode));
      case '/api/auto/budget': return json(200, autoTrader.setBudget(body));
      case '/api/auto/reset': return json(200, autoTrader.resetLedger(body));
      case '/api/auto/rules': return json(200, await autoTrader.addRule(body));
      case '/api/auto/rules/delete': return json(200, autoTrader.deleteRule(body));
      case '/api/auto/resume': return json(200, autoTrader.resume());
      case '/api/auto/tick': autoTrader.assertEnabled(); return json(200, await autoTrader.tick());
      default: return json(404, { error: '없는 주소입니다.' });
    }
  } catch (e) {
    if (!(e instanceof AutoTradeError)) console.error('[오류] 자동매매:', e.message);
    return json(e.status || 500, { error: e.message });
  }
}

// ---------- 챗봇 (DeepSeek / OpenAI) ----------
// 키가 없으면 채팅 기능만 꺼지고 나머지는 그대로 동작한다.
let chatAgent = null;
let chatInfo = { enabled: false, reason: '.env 에 DEEPSEEK_API_KEY 또는 OPENAI_API_KEY 를 설정하면 사용할 수 있습니다.' };
try {
  const provider = createProvider();
  if (provider) {
    const webSearch = createWebSearch();
    chatAgent = new ChatAgent({ provider, webSearch, getPortfolio: getPortfolioCached, getMarketStatus, searchStocks, getQuote: getQuoteWithFundamentals, getChart, getRankingPage, getWatchlist,
      getMemos: async () => markCancelled(journal.memosByDay()), getTrades: (page) => journal.trades(page) });
    chatInfo = { enabled: true, provider: provider.name, model: provider.model, webSearch: webSearch?.name || null };
  }
} catch (e) {
  console.error('[오류] 챗봇 설정:', e.message);
  chatInfo = { enabled: false, reason: e.message };
}

// 호출 제한: 1분에 15회, 동시에 2개까지 (요금과 키움 호출 제한 보호)
const chatHits = [];
let chatRunning = 0;

// ---------- 긴급 차단 API ----------
// GET: 상태, POST: 차단 실행 (OTP 또는 PIN 확인. 둘 다 설정 안 했으면 로그인만으로)
async function handleLockdown(req, res) {
  const json = (status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };
  const needCode = orders.authMode === 'otp' || orders.pinOk;
  if (req.method === 'GET') return json(200, { locked: !!lockdown, ...(lockdown || {}), needCode, auth: orders.authMode === 'otp' ? (orders.pinOk ? 'otp_or_pin' : 'otp') : orders.pinOk ? 'pin' : 'none' });
  if (req.method !== 'POST') return json(405, { error: '허용되지 않은 메서드입니다.' });
  const origin = req.headers.origin;
  if (origin && origin !== `http://${req.headers.host}` && origin !== `https://${req.headers.host}`) return json(403, { error: '허용되지 않은 요청입니다.' });
  if (!/^application\/json/.test(req.headers['content-type'] || '')) return json(415, { error: 'JSON 요청만 받습니다.' });
  let raw = '';
  for await (const chunk of req) { raw += chunk; if (raw.length > 1000) return json(413, { error: '요청이 너무 큽니다.' }); }
  let body;
  try { body = JSON.parse(raw || '{}'); } catch { return json(400, { error: '잘못된 요청입니다.' }); }
  if (lockdown) return json(200, { locked: true, ...lockdown });
  if (needCode) {
    try { orders.checkAuth(body.code, { allowOtp: orders.authMode === 'otp', allowPin: orders.pinOk }); }
    catch (e) { return json(e.status || 401, { error: e.message }); }
  }

  const ip = clientIp(req);
  const token = tokenCache.token;
  lockdown = { at: new Date().toISOString(), ip, revoked: false };
  tokenCache = { token: null, expiresAt: 0 };
  if (token) {
    try { lockdown.revokeMsg = await revokeToken(token); lockdown.revoked = true; }
    catch (e) { lockdown.revokeError = e.message; }
  } else {
    lockdown.revokeMsg = '발급된 토큰이 없었습니다.';
  }
  securityLog({ type: 'lockdown', ...lockdown });
  console.warn(`[보안] 긴급 차단 실행 (${ip}) — 토큰 폐기: ${lockdown.revoked ? '성공' : lockdown.revokeError || lockdown.revokeMsg}`);
  return json(200, { locked: true, ...lockdown });
}

function securityLog(entry) {
  try {
    const dir = process.env.DATA_DIR || path.join(__dirname, 'data');
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, 'security.jsonl'), JSON.stringify(entry) + '\n');
  } catch (e) { console.error('[오류] 보안 기록 저장 실패:', e.message); }
}

async function handleChat(req, res) {
  const json = (status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };
  if (req.method === 'GET') return json(200, chatInfo);
  if (req.method !== 'POST') return json(405, { error: '허용되지 않은 메서드입니다.' });
  // 다른 사이트가 브라우저를 통해 몰래 보내지 못하도록: 같은 출처의 JSON 요청만
  const origin = req.headers.origin;
  if (origin && origin !== `http://${req.headers.host}` && origin !== `https://${req.headers.host}`) return json(403, { error: '허용되지 않은 요청입니다.' });
  if (!/^application\/json/.test(req.headers['content-type'] || '')) return json(415, { error: 'JSON 요청만 받습니다.' });
  if (!chatAgent) return json(503, { error: chatInfo.reason });

  let raw = '';
  for await (const chunk of req) { raw += chunk; if (raw.length > 60_000) return json(413, { error: '대화가 너무 깁니다. 새 대화를 시작하세요.' }); }
  let body;
  try { body = JSON.parse(raw); } catch { return json(400, { error: '잘못된 요청입니다.' }); }
  const history = (Array.isArray(body.messages) ? body.messages : [])
    .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim())
    .slice(-16)
    .map((m) => ({ role: m.role, content: m.content.slice(0, 4000) }));
  if (!history.length || history[history.length - 1].role !== 'user') return json(400, { error: '질문이 없습니다.' });

  const now = Date.now();
  while (chatHits.length && now - chatHits[0] > 60_000) chatHits.shift();
  if (chatHits.length >= 15 || chatRunning >= 2) return json(429, { error: '질문이 너무 잦습니다. 잠시 후 다시 시도하세요.' });
  chatHits.push(now);
  chatRunning++;

  // 답변은 SSE 로 흘려 보냄. 브라우저가 연결을 끊으면 LLM 호출도 중단
  const ac = new AbortController();
  res.on('close', () => ac.abort());
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
  const send = (ev) => { if (!res.writableEnded) res.write(`data: ${JSON.stringify(ev)}\n\n`); };
  try {
    await chatAgent.run({ history, context: body.context, signal: ac.signal, onEvent: send });
    send({ type: 'done' });
  } catch (e) {
    if (!ac.signal.aborted) { console.error('[오류] 챗봇:', e.message); send({ type: 'error', message: e.message }); }
  } finally {
    chatRunning--;
    res.end();
  }
}

const server = http.createServer(async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  if (!checkAuth(req, res)) return;
  const url = new URL(req.url, `http://${req.headers.host}`);

  if (url.pathname === '/api/lockdown') return handleLockdown(req, res);
  if (lockdown && url.pathname.startsWith('/api/') && url.pathname !== '/api/order/status') {
    res.writeHead(423, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({ error: new LockdownError().message, lockdown: true }));
  }
  if (url.pathname === '/api/chat') return handleChat(req, res);
  if (url.pathname === '/api/market') {
    const data = await getMarketStatus().catch((e) => ({ error: e.message }));
    res.writeHead(data.error ? 502 : 200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify(data));
  }
  if (url.pathname.startsWith('/api/order/')) return handleOrder(req, res, url);
  if (url.pathname.startsWith('/api/journal/')) return handleJournal(req, res, url);
  if (url.pathname === '/api/memos' || url.pathname.startsWith('/api/memos/')) return handleMemos(req, res, url);
  if (url.pathname === '/api/auto' || url.pathname.startsWith('/api/auto/')) return handleAuto(req, res, url);

  if (url.pathname === '/api/portfolio') {
    try {
      const data = await getAll();
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(data));
    } catch (e) {
      console.error('[오류]', e.message);
      res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  if (url.pathname === '/api/watchlist') {
    try {
      const data = await getWatchlist();
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(data));
    } catch (e) {
      console.error('[오류] 관심종목:', e.message);
      res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  if (url.pathname === '/api/search' || url.pathname === '/api/quote' || url.pathname === '/api/fundamentals') {
    const send = (status, obj) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(obj));
    };
    try {
      if (url.pathname === '/api/search') {
        const q = (url.searchParams.get('q') || '').slice(0, 40);
        return send(200, { q, items: await searchStocks(q) });
      }
      const market = url.searchParams.get('market') === 'us' ? 'us' : 'dom';
      const raw = (url.searchParams.get('code') || '').trim();
      const code = market === 'us' ? raw : raw.toUpperCase(); // 미국 코드는 대소문자 구분
      if (!/^[A-Za-z0-9._]{1,12}$/.test(code)) return send(400, { error: '잘못된 요청입니다.' });
      if (url.pathname === '/api/fundamentals') {
        return send(200, market === 'us' ? await getUsFundamentals(await getQuote('us', code)) : await getFundamentals(code));
      }
      return send(200, await getQuote(market, code));
    } catch (e) {
      console.error('[오류] 검색/시세:', e.message);
      return send(502, { error: e.message });
    }
  }

  if (url.pathname === '/api/ranking') {
    const tab = url.searchParams.get('tab') || 'kospi';
    const by = url.searchParams.get('by') || 'vol';
    const page = Math.max(1, parseInt(url.searchParams.get('page'), 10) || 1);
    const size = Math.min(100, Math.max(5, parseInt(url.searchParams.get('size'), 10) || 20));
    const send = (status, obj) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(obj));
    };
    if (!RANK_TABS.includes(tab) || !RANK_BY.includes(by)) return send(400, { error: '잘못된 요청입니다.' });
    try {
      send(200, await getRankingPage(tab, by, page, size));
    } catch (e) {
      console.error('[오류] 순위:', e.message);
      send(502, { error: e.message });
    }
    return;
  }

  if (url.pathname === '/api/chart') {
    const market = url.searchParams.get('market') === 'us' ? 'us' : 'dom';
    const rawCode = (url.searchParams.get('code') || '').trim();
    const code = market === 'us' ? rawCode : rawCode.toUpperCase(); // 미국 코드는 대소문자 구분
    const period = url.searchParams.get('period') || 'D';
    const json = (status, obj) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(obj));
    };
    if (!/^[A-Za-z0-9._]{1,12}$/.test(code) || !CHART_LOOKBACK_DAYS[period]) return json(400, { error: '잘못된 요청입니다.' });
    try {
      json(200, await getChart(market, code, period));
    } catch (e) {
      console.error('[오류] 차트:', e.message);
      json(502, { error: e.message });
    }
    return;
  }

  const rel = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\/+/, '');
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    res.end(buf);
  });
});

// 기본은 127.0.0.1 바인딩 (이 PC 또는 같은 서버의 리버스 프록시만 접근)
// 서버를 끌 때(systemctl stop/restart, Ctrl+C) 쓰던 토큰을 폐기해 유효한 토큰이 남지 않게 함
let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  autoTrader.stop();
  const token = tokenCache.token;
  if (token && !lockdown) {
    try { await revokeToken(token, 3000); console.log(`[종료] ${signal}: 접근 토큰을 폐기했습니다.`); }
    catch (e) { console.warn(`[종료] ${signal}: 토큰 폐기 실패 — ${e.message}`); }
  }
  server.close();
  process.exit(0);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

server.listen(PORT, HOST, () => {
  console.log(`키움 포트폴리오 대시보드: http://${IS_LOOPBACK ? 'localhost' : HOST}:${PORT}  (${MODE === 'mock' ? '모의투자' : '실전투자'})${DASH_PASSWORD ? ' · 비밀번호 사용' : ''}`);
  console.log(chatInfo.enabled ? `챗봇: ${chatInfo.provider} · ${chatInfo.model}${chatInfo.webSearch ? ` · 웹 검색 ${chatInfo.webSearch}` : ' · 웹 검색 없음'}` : '챗봇: 꺼짐 (' + chatInfo.reason + ')');
  console.log(orders.enabled ? `주문: 켜짐 (${orders.authMode === 'otp' ? 'OTP 인증' : 'PIN 인증'} · 1회 ${orders.maxKrw.toLocaleString()}원 · 하루 ${orders.dailyMaxKrw.toLocaleString()}원 한도, 기록 ${orders.logFile})` : '주문: 꺼짐');
  console.log(autoTrader.enabled ? `자동매매: 켜짐 (모드 ${autoTrader.state.mode} · ${autoTrader.intervalMs / 1000}초마다 평가 · 기록 ${autoTrader.logPath})` : '자동매매: 꺼짐');
  autoTrader.start();
  // 첫 검색이 느리지 않도록 종목 목록을 미리 받아 둠
  getMaster().then((items) => console.log(`종목 목록 ${items.length.toLocaleString()}개 준비됨`))
    .catch((e) => console.warn('[경고] 종목 목록 미리 받기 실패 (검색 시 다시 시도):', e.message));
});
