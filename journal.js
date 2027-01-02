// 매매 일지: 키움의 확정 손익·지난 주문에 메모를 붙인다 (조회만 한다)
//
//  - 확정 손익: 국내 ka10073, 미국 ust21530. 주문별이 아니라 날짜·종목별로 온다
//  - 지난 주문: 미국은 ust21180 으로 기간 조회. 국내 kt00007 은 하루씩만 되므로,
//    kt00015(거래내역)와 이 앱 주문 기록으로 거래한 날을 먼저 찾아 그날만 조회한다
//  - 조회 기간 제한(국내 손익 3개월, 미국 6개월) 때문에 90일씩 나눠 본다. page 0 이 최근 90일
//  - 영웅문 등 이 앱 밖에서 낸 주문과 거래도 나온다

const { tradeDay, normNo, TAGS } = require('./memo');

const PAGE_DAYS = 90;
const MAX_PAGE = 20;
const CACHE_MS = 5 * 60_000;
const DOM_DAYS_MAX = 30; // 국내 주문을 하루씩 조회할 최대 일수 (키움 호출 제한 보호)
const REVIEW_PAGES = 4;  // 돌아보기: 최근 360일까지
const DAY_MS = 24 * 3600_000;

const num = (v) => { const x = Number(String(v ?? '').replace(/[,\s]/g, '')); return Number.isFinite(x) ? x : 0; };
const abs = (v) => Math.abs(num(v));
const str = (v) => String(v ?? '').trim();
const kst = (t) => new Date(new Date(t).getTime() + 9 * 3600_000).toISOString().slice(0, 10);
const dash = (d) => { const t = str(d); return /^\d{8}$/.test(t) ? `${t.slice(0, 4)}-${t.slice(4, 6)}-${t.slice(6)}` : ''; };
const plain = (d) => d.replace(/-/g, '');
const dayGap = (a, b) => Math.abs(new Date(a) - new Date(b)) / DAY_MS;

function periodOf(page, now = Date.now()) {
  const p = Math.min(MAX_PAGE, Math.max(0, Math.trunc(Number(page)) || 0));
  return { page: p, start: kst(now - (p * PAGE_DAYS + PAGE_DAYS - 1) * DAY_MS), end: kst(now - p * PAGE_DAYS * DAY_MS), last: p === MAX_PAGE };
}

// 체결 결과 표시. 수량은 주문·체결·잔량 기준
function resultOf({ ordQty, filledQty, remainQty, modified }) {
  const label = filledQty >= ordQty && ordQty > 0 ? '체결' : filledQty > 0 ? '일부 체결' : modified ? '정정됨' : '체결 안 됨';
  return { label, ordQty, filledQty, remainQty };
}

class Journal {
  // deps: { callTr, memos, orders, getPortfolio, markCancelled, pause }
  constructor(deps) {
    this.d = deps;
    this.pause = deps.pause ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.cache = new Map();
  }

  // 거래가 없는 기간이면 빈 목록 대신 오류로 답하는 TR 이 있다 (ust21530: [2000](571758:조회내역이 없습니다.))
  async call(endpoint, apiId, body, opt) {
    try { return await this.d.callTr(endpoint, apiId, body, opt); }
    catch (e) { if (/571758|조회내역이 없습니다/.test(e.returnMsg || e.message)) return {}; throw e; }
  }

  // 지난 기간은 바뀌지 않으므로 잠시 기억. 동시에 여러 번 불러도 한 번만 조회하고, 실패는 기억하지 않는다
  cached(key, fn) {
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.data;
    const data = fn();
    this.cache.set(key, { at: Date.now(), data });
    data.catch(() => this.cache.delete(key));
    return data;
  }
  clearCache() { this.cache.clear(); }

  // 거래일 최신순, 같은 날이면 나중에 쓴 것 먼저
  memosByDay() { return this.d.memos.all().reverse().sort((a, b) => tradeDay(b).localeCompare(tradeDay(a))); }

  // ---------- 판 거래 ----------
  async trades(page) {
    const period = periodOf(page);
    const [dom, us, past] = await Promise.allSettled([
      this.cached(`pl:dom:${period.start}`, () => this.domTrades(period)),
      this.cached(`pl:us:${period.start}`, () => this.usTrades(period)),
      this.brokerOrders(period),
    ]);
    const errors = {};
    if (dom.status === 'rejected') errors.dom = dom.reason.message;
    if (us.status === 'rejected') errors.us = us.reason.message;
    const broker = past.value || { rows: [], errors: {} };
    const sells = this.mergeOrders(period, broker.rows).filter((o) => o.side === 'sell');
    const memos = this.memosByDay();

    const items = [...(dom.value || []), ...(us.value || [])].map((t) => {
      const same = (m) => m.market === t.market && m.code === t.code;
      const orders = this.d.memos.attach(sells.filter((o) => same(o) && o.day === t.date && o.result?.filledQty !== 0));
      const linked = new Set(orders.map((o) => o.memo?.id).filter(Boolean));
      return {
        ...t,
        orders: orders.map(({ ordNo, orderTs, orderDate, memo }) => ({ ordNo, orderTs, orderDate, hasMemo: !!memo })),
        sellMemos: memos.filter((m) => same(m) && m.side === 'sell' && (linked.has(m.id) || tradeDay(m) === t.date)),
        // 여러 번 나눠 샀으면 어느 매수분을 판 것인지 정할 수 없어 그전에 쓴 매수 메모를 모두 보여 줌
        buyMemos: memos.filter((m) => same(m) && m.side === 'buy' && tradeDay(m) <= t.date),
      };
    }).sort((a, b) => b.date.localeCompare(a.date) || a.code.localeCompare(b.code));

    const totals = {};
    for (const t of items) {
      const s = (totals[t.market] ||= { count: 0, wins: 0, pl: 0 });
      s.count++; s.pl += t.pl; if (t.pl > 0) s.wins++;
    }
    return { ...period, items, totals, errors };
  }

  async domTrades({ start, end }) {
    const r = await this.call('/api/dostk/acnt', 'ka10073', { stk_cd: '', strt_dt: plain(start), end_dt: plain(end) }, { listKey: 'dt_stk_rlzt_pl' });
    return groupTrades((r.dt_stk_rlzt_pl || []).map((x) => ({
      market: 'dom', date: dash(x.dt), code: str(x.stk_cd).replace(/^A(?=.{6}$)/, ''), name: str(x.stk_nm),
      qty: abs(x.cntr_qty), buyPrice: abs(x.buy_uv), sellPrice: abs(x.cntr_pric),
      pl: num(x.tdy_sel_pl), plRate: num(x.pl_rt), fee: abs(x.tdy_trde_cmsn) + abs(x.tdy_trde_tax),
    })));
  }

  async usTrades({ start, end }) {
    const r = await this.call('/api/us/acnt', 'ust21530', { strt_dt: plain(start), end_dt: plain(end), fc_krw_tp: '0' }, { listKey: 'result_list' });
    return groupTrades((r.result_list || []).map((x) => ({
      market: 'us', date: dash(x.sell_dt), code: str(x.stk_cd), name: str(x.frgn_stk_nm),
      qty: abs(x.sell_qty), buyPrice: abs(x.avg_buy_uv), sellPrice: abs(x.avg_sell_uv),
      pl: num(x.pl_amt), plRate: num(x.pl_rt), fee: abs(x.cmsn_tax), plKrw: num(x.krw_chg_pl_amt),
    })));
  }

  // ---------- 돌아보기: 산 이유별, 계획대로 했는지별 손익 ----------
  async review() {
    const memos = this.d.markCancelled ? this.d.markCancelled(this.memosByDay()) : this.memosByDay();
    const cancelled = new Set(memos.filter((m) => m.cancelled).map((m) => m.id));
    // 첫 메모보다 먼저 판 거래에는 메모가 있을 수 없으므로, 첫 메모가 있는 기간까지만 조회
    const first = memos.length ? tradeDay(memos[memos.length - 1]) : '';
    const items = [], errors = {};
    let start, end;
    for (let page = 0; page < REVIEW_PAGES; page++) {
      if (page && (!first || periodOf(page).end < first)) break;
      const r = await this.trades(page);
      items.push(...r.items);
      Object.assign(errors, r.errors);
      start = r.start; end ??= r.end;
    }
    const rows = items.map((t) => ({
      ...t,
      reason: reasonOf(t.buyMemos.filter((m) => !cancelled.has(m.id))),
      planned: t.sellMemos.find((m) => m.asPlanned !== undefined && !cancelled.has(m.id))?.asPlanned,
    }));
    return {
      start, end, errors, total: rows.length,
      withReason: rows.filter((t) => t.reason).length, withPlan: rows.filter((t) => t.planned !== undefined).length,
      byReason: groupResults(rows, (t) => t.reason, TAGS.buy),
      byPlan: groupResults(rows, (t) => t.planned, [true, false]),
    };
  }

  // ---------- 들고 있는 종목 ----------
  async holdings() {
    const p = await this.d.getPortfolio();
    const memos = this.memosByDay();
    const pick = (market, side) => (side?.holdings || []).map((h) => ({
      market, code: h.code, name: h.name, qty: h.qty, avgPrice: h.avgPrice, curPrice: h.curPrice, profit: h.profit, profitRate: h.profitRate,
      buyMemos: memos.filter((m) => m.market === market && m.code === h.code && m.side === 'buy'),
    }));
    return { items: [...pick('dom', p.domestic), ...pick('us', p.us)], errors: { dom: p.domestic?.error, us: p.us?.error } };
  }

  // ---------- 지난 주문 (오늘 주문 제외) ----------
  async pastOrders(page) {
    const period = periodOf(page);
    const { rows, errors } = await this.brokerOrders(period);
    const today = kst(Date.now());
    const own = this.d.orders.todayOrders();
    // 미국 주문일이 한국 날짜와 하루 다를 수 있어, 오늘 주문 목록에 이미 나오는 것은 번호로 뺌
    const items = this.mergeOrders(period, rows).filter((o) => o.day < today && !own.some((t) => sameNumber(t, o)));
    return { ...period, items: this.d.memos.attach(items), errors };
  }

  // 메모를 달 지난 주문 찾기 (이 앱 밖에서 낸 주문)
  async findOrder(market, ordNo, orderDate) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(orderDate)) return null;
    const ago = Math.floor((new Date(kst(Date.now())) - new Date(orderDate)) / DAY_MS);
    if (!(ago >= 0) || ago >= (MAX_PAGE + 1) * PAGE_DAYS) return null;
    const { rows } = await this.brokerOrders(periodOf(Math.floor(ago / PAGE_DAYS)));
    return rows.find((o) => o.market === market && o.orderDate === orderDate && normNo(o.ordNo) === normNo(ordNo)) || null;
  }

  // 이 앱 주문 기록 + 키움 주문 내역. 같은 주문은 하나로 합쳐 체결 결과를 붙인다
  mergeOrders({ start, end }, brokerRows) {
    const own = [...this.d.orders.todayOrders().filter((o) => o.ok), ...this.d.orders.pastOrders()]
      .map((o) => ({ ...o, orderTs: o.ts, day: kst(o.ts), source: 'app' })).filter((o) => o.day >= start && o.day <= end);
    const used = new Set();
    const merged = own.map((o) => {
      const mine = brokerRows.filter((b) => sameNumber(o, b));
      mine.forEach((b) => used.add(b));
      // 정정하면 주문번호마다 한 줄씩 올 수 있어 체결 수량은 더하고, 가격은 수량으로 평균
      const filledQty = mine.reduce((a, b) => a + b.result.filledQty, 0);
      const fillPrice = filledQty ? mine.reduce((a, b) => a + b.result.filledQty * b.fillPrice, 0) / filledQty : 0;
      return { ...o, day: mine[0]?.day || o.day, fillPrice, result: mine.length ? resultOf({ ordQty: o.qty, filledQty, remainQty: Math.max(0, o.qty - filledQty) }) : null };
    });
    const at = (o) => o.orderTs ? new Date(o.orderTs).getTime() : new Date(`${o.orderDate}T${o.time || '00:00:00'}+09:00`).getTime();
    return [...merged, ...brokerRows.filter((b) => !used.has(b))].sort((a, b) => at(b) - at(a));
  }

  async brokerOrders(period) {
    const [dom, us] = await Promise.allSettled([
      this.cached(`ord:dom:${period.start}`, () => this.domOrders(period)),
      this.cached(`ord:us:${period.start}`, () => this.usOrders(period)),
    ]);
    const errors = {};
    if (dom.status === 'rejected') errors.dom = dom.reason.message;
    if (us.status === 'rejected') errors.us = us.reason.message;
    if (dom.value?.skippedDays) errors.dom = `거래한 날이 많아 최근 ${DOM_DAYS_MAX}일치만 조회했습니다.`;
    return { rows: [...(dom.value?.rows || []), ...(us.value || [])], errors };
  }

  async usOrders({ start, end }) {
    const r = await this.call('/api/us/acnt', 'ust21180', { strt_dt: plain(start), end_dt: plain(end), slby_tp: '0', stex_tp: '', stk_cd: '', oppo_trde_tp: '%' }, { listKey: 'result_list' });
    return (r.result_list || []).map((x) => brokerRow('us', dash(x.ord_dt), {
      ordNo: str(x.ord_no), code: str(x.stk_cd), name: str(x.stk_nm), sideText: x.slby_tp_nm, typeText: x.trde_tp, channel: x.inpt_chnl_tp_nm,
      ordQty: abs(x.ord_qty), filledQty: abs(x.cntr_qty), remainQty: abs(x.ord_remnq), price: abs(x.ord_uv), fillPrice: abs(x.cntr_uv), time: x.ord_time, modified: abs(x.mdfy_qty) > 0,
    }));
  }

  async domOrders({ start, end }) {
    const r = await this.call('/api/dostk/acnt', 'kt00015', { strt_dt: plain(start), end_dt: plain(end), tp: '3', stk_cd: '', crnc_cd: '', gds_tp: '1', frgn_stex_code: '', dmst_stex_tp: '%', qry_sort_tp: '1' }, { listKey: 'trst_ovrl_trde_prps_array' });
    const days = new Set((r.trst_ovrl_trde_prps_array || []).map((x) => dash(x.cntr_dt) || dash(x.trde_dt)).filter(Boolean));
    for (const o of this.d.orders.pastOrders()) if (o.market === 'dom') days.add(kst(o.ts));
    const list = [...days].filter((d) => d >= start && d <= end).sort().reverse();
    const rows = [];
    for (const [i, day] of list.slice(0, DOM_DAYS_MAX).entries()) {
      if (i) await this.pause(250);
      const q = await this.call('/api/dostk/acnt', 'kt00007', { ord_dt: plain(day), qry_tp: '1', stk_bond_tp: '1', sell_tp: '0', stk_cd: '', fr_ord_no: '', dmst_stex_tp: '%' }, { listKey: 'acnt_ord_cntr_prps_dtl' });
      for (const x of q.acnt_ord_cntr_prps_dtl || []) rows.push(brokerRow('dom', day, {
        ordNo: str(x.ord_no), code: str(x.stk_cd).replace(/^[AJQ](?=.{6}$)/, ''), name: str(x.stk_nm), sideText: x.io_tp_nm, typeText: x.trde_tp, channel: x.comm_ord_tp,
        ordQty: abs(x.ord_qty), filledQty: abs(x.cntr_qty), remainQty: abs(x.ord_remnq), price: abs(x.ord_uv), fillPrice: abs(x.cntr_uv), time: x.ord_tm, modified: /정정/.test(str(x.mdfy_cncl)),
      }));
    }
    return { rows, skippedDays: list.length > DOM_DAYS_MAX };
  }
}

// 한 거래의 산 이유 하나. 판 날에 가장 가까운 매수 메모의 태그를 쓰되, '추가매수'는 그전에 적은 이유가 있으면 그것을 쓴다
function reasonOf(buyMemos) {
  const tags = buyMemos.map((m) => m.tag).filter(Boolean);
  return tags.find((t) => t !== '추가매수') ?? tags[0];
}

// keys 순서대로 묶고, 적지 않은 거래(key: null)는 맨 뒤. 원화와 달러는 더할 수 없어 손익은 시장별로, 수익률은 거래마다 같은 비중으로 평균
function groupResults(rows, keyOf, keys) {
  return [...keys, undefined].map((key) => {
    const list = rows.filter((t) => keyOf(t) === key);
    const pl = {};
    for (const t of list) pl[t.market] = (pl[t.market] || 0) + t.pl;
    return { key: key ?? null, count: list.length, wins: list.filter((t) => t.pl > 0).length, avgRate: list.reduce((a, t) => a + t.plRate, 0) / (list.length || 1), pl };
  }).filter((g) => g.count);
}

function brokerRow(market, day, x) {
  const marketOrder = /시장가/.test(str(x.typeText));
  return {
    market, source: 'broker', orderDate: day, day, time: str(x.time), ordNo: x.ordNo, code: x.code, name: x.name, channel: str(x.channel),
    side: /매도/.test(str(x.sideText)) ? 'sell' : 'buy', priceType: marketOrder ? 'market' : 'limit',
    qty: x.ordQty, price: marketOrder ? null : x.price, fillPrice: x.fillPrice, result: resultOf(x),
  };
}

// 이 앱 주문(정정 이력 포함)과 키움 주문이 같은 것인지. 주문번호는 다시 쓰이므로 날짜도 확인 (미국은 하루 차이 허용)
function sameNumber(own, b) {
  return b.source === 'broker' && own.market === b.market && own.code === b.code && own.side === b.side
    && (own.chain || [own.ordNo]).some((no) => normNo(no) === normNo(b.ordNo)) && dayGap(kst(own.ts), b.orderDate) <= 1;
}

// 같은 날 같은 종목이 여러 줄로 오면 한 줄로 합침
function groupTrades(rows) {
  const map = new Map();
  for (const r of rows) {
    if (!r.date || !r.code) continue;
    const key = `${r.date}:${r.code}`, g = map.get(key);
    if (!g) { map.set(key, { ...r }); continue; }
    const qty = g.qty + r.qty;
    g.buyPrice = (g.buyPrice * g.qty + r.buyPrice * r.qty) / (qty || 1);
    g.sellPrice = (g.sellPrice * g.qty + r.sellPrice * r.qty) / (qty || 1);
    g.qty = qty; g.pl += r.pl; g.fee += r.fee;
    if (g.plKrw != null) g.plKrw += r.plKrw;
    g.plRate = g.buyPrice * qty ? (g.pl / (g.buyPrice * qty)) * 100 : 0;
  }
  return [...map.values()];
}

module.exports = { Journal, periodOf };
