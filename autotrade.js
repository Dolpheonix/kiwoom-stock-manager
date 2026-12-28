// 자동매매 1단계: 모의 실행 + 예산 장부 + 조건 주문
//
// - 실제 주문은 내지 않는다. 조건이 맞으면 "이 가격에 이만큼 샀/팔았을 것"을 장부에 기록한다.
// - 예산 장부: 시장별(국내 원, 미국 달러) 예산 안에서만 사고, 자동매매가 산 수량만 판다.
//   계좌의 다른 보유 종목은 건드리지 않는다.
// - 규칙은 한 번 실행되면 끝난다(실행 전에 먼저 기록해서 재시작해도 두 번 실행되지 않음).
// - 이상하면 스스로 멈춘다: 시세 조회 연속 실패, 하루 최대 주문 수 도달.
// - 서버 두 곳(집 PC, AWS)이 같은 계좌를 보므로, AUTOTRADE_ENABLED=1 은 한 곳에서만 켠다.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

class AutoTradeError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

const RULE_TYPES = {
  buy_below: { side: 'buy', label: '이하면 매수', hit: (p, t) => p <= t },
  sell_below: { side: 'sell', label: '이하면 매도 (손절)', hit: (p, t) => p <= t },
  sell_above: { side: 'sell', label: '이상이면 매도 (익절)', hit: (p, t) => p >= t },
};
const MARKETS = ['dom', 'us'];
const BUDGET_MAX = { dom: 10_000_000, us: 10_000 }; // 1단계 상한: 국내 1천만 원, 미국 1만 달러
const MAX_RULES = 30;
const QUOTE_FAIL_LIMIT = 3;
const LIMIT_SLIPPAGE = 0.01; // 실전 전환 시 낼 지정가: 매수는 현재가 +1%, 매도는 -1% (바로 체결되도록)

const numEnv = (v, d) => (v != null && v !== '' && isFinite(Number(v)) ? Number(v) : d);
const r2 = (n) => Math.round(n * 100) / 100;
const kstDay = (ms) => new Date(ms + 9 * 3600_000).toISOString().slice(0, 10);
const posKey = (market, code) => `${market}:${code}`;
// 국내 호가 단위 (2023년 개편 기준)
const krxTick = (p) => (p < 2000 ? 1 : p < 5000 ? 5 : p < 20000 ? 10 : p < 50000 ? 50 : p < 200000 ? 100 : p < 500000 ? 500 : 1000);
function limitPrice(market, side, cur) {
  const raw = cur * (side === 'buy' ? 1 + LIMIT_SLIPPAGE : 1 - LIMIT_SLIPPAGE);
  if (market === 'us') return side === 'buy' ? Math.ceil(raw * 100) / 100 : Math.floor(raw * 100) / 100;
  const t = krxTick(raw);
  return side === 'buy' ? Math.ceil(raw / t) * t : Math.floor(raw / t) * t;
}

function emptyState() {
  return {
    mode: 'off',                       // off | paper (실전은 2단계)
    budget: { dom: 0, us: 0 },         // 설정한 예산
    cash: { dom: 0, us: 0 },           // 장부상 남은 현금
    fees: { dom: 0, us: 0 },           // 추정 수수료 누계
    realized: { dom: 0, us: 0 },       // 실현 손익 (수수료 차감)
    positions: {},                     // 'us:AAPL' → { market, code, name, qty, avgPrice }
    rules: [],
    halted: null,                      // { at, reason }
    ordersByDay: {},                   // 'YYYY-MM-DD' → 건수
  };
}

class AutoTrader {
  // deps: { getQuote(market, code), getMarketStatus(), isLocked(), env, now() }
  constructor(deps) {
    this.d = deps;
    const env = deps.env || process.env;
    this.now = deps.now || Date.now;
    this.enabled = env.AUTOTRADE_ENABLED === '1';
    this.reason = this.enabled ? null : '.env 에 AUTOTRADE_ENABLED=1 을 설정하면 사용할 수 있습니다. 같은 계좌를 보는 서버가 여러 대면 한 곳에서만 켜세요.';
    this.intervalMs = Math.min(600, Math.max(30, numEnv(env.AUTOTRADE_INTERVAL_SEC, 60))) * 1000;
    this.feeRate = { dom: numEnv(env.AUTOTRADE_FEE_DOM, 0.00015), us: numEnv(env.AUTOTRADE_FEE_US, 0.0025) };
    this.maxOrdersPerDay = Math.max(1, Math.floor(numEnv(env.AUTOTRADE_MAX_ORDERS_PER_DAY, 5)));
    const dataDir = env.DATA_DIR || path.join(__dirname, 'data');
    this.statePath = path.join(dataDir, 'autotrade.json');
    this.logPath = path.join(dataDir, 'autotrade.jsonl');
    fs.mkdirSync(dataDir, { recursive: true });
    this.state = this.load();
    this.quoteFails = 0;
    this.lastQuotes = {};   // 'us:AAPL' → { price, at }
    this.lastTick = null;   // { at, result }
    this.running = false;
    this.timer = null;
  }

  // ---------- 저장 ----------
  load() {
    try {
      const s = JSON.parse(fs.readFileSync(this.statePath, 'utf8'));
      const base = emptyState();
      return { ...base, ...s, budget: { ...base.budget, ...s.budget }, cash: { ...base.cash, ...s.cash }, fees: { ...base.fees, ...s.fees }, realized: { ...base.realized, ...s.realized } };
    } catch { return emptyState(); }
  }
  save() {
    const tmp = this.statePath + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 1));
    fs.renameSync(tmp, this.statePath);
  }
  log(entry) {
    const line = { ts: new Date(this.now()).toISOString(), ...entry };
    fs.appendFileSync(this.logPath, JSON.stringify(line) + '\n');
    return line;
  }
  recentLog(n = 50) {
    try {
      const lines = fs.readFileSync(this.logPath, 'utf8').trim().split('\n').filter(Boolean);
      return lines.slice(-n).reverse().map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    } catch { return []; }
  }

  assertEnabled() { if (!this.enabled) throw new AutoTradeError(this.reason, 403); }

  // ---------- 상태 ----------
  status() {
    const s = this.state;
    const today = kstDay(this.now());
    const summary = {};
    for (const m of MARKETS) {
      const pos = Object.values(s.positions).filter((p) => p.market === m);
      const evalValue = pos.reduce((a, p) => a + p.qty * (this.lastQuotes[posKey(m, p.code)]?.price ?? p.avgPrice), 0);
      const total = s.cash[m] + evalValue;
      summary[m] = { budget: s.budget[m], cash: r2(s.cash[m]), evalValue: r2(evalValue), total: r2(total), profit: r2(total - s.budget[m]),
        profitRate: s.budget[m] ? r2((total / s.budget[m] - 1) * 100) : 0, fees: r2(s.fees[m]), realized: r2(s.realized[m]) };
    }
    return {
      enabled: this.enabled, reason: this.reason, mode: s.mode, halted: s.halted,
      intervalSec: this.intervalMs / 1000, feeRate: this.feeRate, maxOrdersPerDay: this.maxOrdersPerDay, todayOrders: s.ordersByDay[today] || 0,
      lastTick: this.lastTick, summary,
      positions: Object.values(s.positions).map((p) => {
        const q = this.lastQuotes[posKey(p.market, p.code)];
        return { ...p, curPrice: q?.price ?? null, profit: q ? r2((q.price - p.avgPrice) * p.qty) : null, profitRate: q ? r2((q.price / p.avgPrice - 1) * 100) : null };
      }),
      rules: s.rules.map((r) => {
        const q = this.lastQuotes[posKey(r.market, r.code)];
        return { ...r, typeLabel: RULE_TYPES[r.type].label, side: RULE_TYPES[r.type].side, curPrice: q?.price ?? null, quoteAt: q?.at ?? null,
          gapPct: q ? r2((r.price / q.price - 1) * 100) : null };
      }),
    };
  }

  // ---------- 설정 ----------
  setMode(mode) {
    this.assertEnabled();
    if (mode === 'real') throw new AutoTradeError('실전 주문은 아직 지원하지 않습니다. 모의 실행 기록을 충분히 확인한 뒤 2단계에서 추가합니다.');
    if (!['off', 'paper'].includes(mode)) throw new AutoTradeError('모드가 올바르지 않습니다.');
    if (mode === 'paper' && !MARKETS.some((m) => this.state.budget[m] > 0)) throw new AutoTradeError('먼저 예산을 설정하세요.');
    if (this.state.mode === mode) return this.status();
    this.state.mode = mode;
    this.save();
    this.log({ type: 'mode', mode });
    return this.status();
  }

  // 예산을 정하면 장부 현금이 그 금액으로 초기화된다 (그 시장에 보유가 없을 때만)
  setBudget({ market, amount }) {
    this.assertEnabled();
    if (!MARKETS.includes(market)) throw new AutoTradeError('시장이 올바르지 않습니다.');
    const a = Number(amount);
    if (!isFinite(a) || a < 0) throw new AutoTradeError('예산은 0 이상으로 입력하세요.');
    if (a > BUDGET_MAX[market]) throw new AutoTradeError(`1단계 예산 상한은 ${market === 'us' ? '$' + BUDGET_MAX.us.toLocaleString() : BUDGET_MAX.dom.toLocaleString() + '원'}입니다.`);
    if (Object.values(this.state.positions).some((p) => p.market === market)) throw new AutoTradeError('자동매매가 보유한 종목이 있으면 예산을 바꿀 수 없습니다. 먼저 모두 매도하거나 장부를 초기화하세요.');
    const amt = market === 'dom' ? Math.floor(a) : r2(a);
    Object.assign(this.state, {
      budget: { ...this.state.budget, [market]: amt }, cash: { ...this.state.cash, [market]: amt },
      fees: { ...this.state.fees, [market]: 0 }, realized: { ...this.state.realized, [market]: 0 },
    });
    if (this.state.mode !== 'off' && !MARKETS.some((m) => this.state.budget[m] > 0)) this.state.mode = 'off';
    this.save();
    this.log({ type: 'budget', market, amount: amt });
    return this.status();
  }

  // 장부 초기화: 모의 보유를 지우고 현금을 예산으로 되돌림 (모의 실행이라 실제 계좌와 무관)
  resetLedger({ market }) {
    this.assertEnabled();
    if (!MARKETS.includes(market)) throw new AutoTradeError('시장이 올바르지 않습니다.');
    for (const k of Object.keys(this.state.positions)) if (this.state.positions[k].market === market) delete this.state.positions[k];
    this.state.cash[market] = this.state.budget[market];
    this.state.fees[market] = 0;
    this.state.realized[market] = 0;
    this.save();
    this.log({ type: 'reset', market });
    return this.status();
  }

  async addRule(input) {
    this.assertEnabled();
    if (this.state.rules.filter((r) => r.status === 'active').length >= MAX_RULES) throw new AutoTradeError(`활성 규칙은 ${MAX_RULES}개까지입니다.`);
    const market = MARKETS.includes(input.market) ? input.market : null;
    const type = RULE_TYPES[input.type] ? input.type : null;
    if (!market || !type) throw new AutoTradeError('규칙 정보가 올바르지 않습니다.');
    const raw = String(input.code || '').trim();
    const code = market === 'us' ? raw : raw.toUpperCase();
    if (!(market === 'dom' ? /^[0-9A-Z]{6}$/ : /^[A-Za-z0-9.]{1,12}$/).test(code)) throw new AutoTradeError('종목코드가 올바르지 않습니다.');
    const price = Number(input.price);
    if (!(price > 0) || !isFinite(price)) throw new AutoTradeError('기준 가격을 입력하세요.');
    if (market === 'dom' && !Number.isInteger(price)) throw new AutoTradeError('국내 주식 가격은 원 단위 정수로 입력하세요.');
    const side = RULE_TYPES[type].side;
    // 매도 수량은 비우면(0) 자동매매가 가진 수량 전부
    const qty = input.qty === '' || input.qty == null ? (side === 'sell' ? 0 : NaN) : Number(input.qty);
    if (!Number.isInteger(qty) || qty < (side === 'buy' ? 1 : 0) || qty > 100_000) throw new AutoTradeError(side === 'buy' ? '매수 수량은 1주 이상 정수로 입력하세요.' : '매도 수량은 정수로 입력하세요. 비우면 전량입니다.');

    let quote;
    try { quote = await this.d.getQuote(market, code); } catch (e) { throw new AutoTradeError(`종목을 확인할 수 없습니다: ${e.message}`); }
    if (!quote?.curPrice) throw new AutoTradeError('현재가를 확인할 수 없는 종목입니다.');
    const realCode = market === 'us' && quote.code ? quote.code : code;
    if (side === 'buy') {
      const need = price * qty * (1 + this.feeRate[market]);
      if (need > this.state.budget[market]) throw new AutoTradeError(`예산(${fmt(market, this.state.budget[market])})으로 살 수 없는 규칙입니다. 필요 약 ${fmt(market, need)}`);
    }
    // 이미 조건을 만족하면 등록하자마자 실행되므로 알려 줌
    const already = RULE_TYPES[type].hit(quote.curPrice, price);
    const rule = { id: crypto.randomBytes(6).toString('hex'), market, code: realCode, name: quote.name || realCode, type, price, qty,
      status: 'active', createdAt: new Date(this.now()).toISOString() };
    this.state.rules.push(rule);
    this.lastQuotes[posKey(market, realCode)] = { price: quote.curPrice, at: new Date(this.now()).toISOString() };
    this.save();
    this.log({ type: 'rule_add', rule });
    return { rule, warning: already ? `지금 가격(${fmt(market, quote.curPrice)})이 이미 조건을 만족해서 다음 평가 때 바로 실행됩니다.` : null };
  }

  deleteRule({ id }) {
    this.assertEnabled();
    const i = this.state.rules.findIndex((r) => r.id === id);
    if (i < 0) throw new AutoTradeError('없는 규칙입니다.', 404);
    const [rule] = this.state.rules.splice(i, 1);
    this.save();
    this.log({ type: 'rule_delete', ruleId: id, code: rule.code });
    return this.status();
  }

  resume() {
    this.assertEnabled();
    this.state.halted = null;
    this.quoteFails = 0;
    this.save();
    this.log({ type: 'resume' });
    return this.status();
  }

  halt(reason) {
    this.state.halted = { at: new Date(this.now()).toISOString(), reason };
    this.save();
    this.log({ type: 'halt', reason });
    console.warn(`[자동매매] 정지: ${reason}`);
  }

  // ---------- 평가 ----------
  start() {
    if (!this.enabled || this.timer) return;
    this.timer = setInterval(() => this.tick().catch((e) => console.error('[자동매매] 평가 오류:', e.message)), this.intervalMs);
    this.timer.unref?.();
  }
  stop() { clearInterval(this.timer); this.timer = null; }

  async tick() {
    const done = (result) => { this.lastTick = { at: new Date(this.now()).toISOString(), result }; return this.lastTick; };
    if (!this.enabled) return done('꺼짐');
    if (this.state.mode === 'off') return done('꺼짐');
    if (this.state.halted) return done('정지됨');
    if (this.d.isLocked?.()) return done('긴급 차단 중');
    if (this.running) return done('이전 평가 진행 중');
    this.running = true;
    try {
      let mkt;
      try { mkt = await this.d.getMarketStatus(); } catch (e) { return done(`장 상태 확인 실패: ${e.message}`); }
      const active = this.state.rules.filter((r) => r.status === 'active');
      const open = { dom: mkt?.krx?.regular === true, us: mkt?.us?.regular === true };
      const targets = active.filter((r) => open[r.market]);
      if (!active.length) return done('활성 규칙 없음');
      if (!targets.length) return done('정규장 시간이 아님');

      const quotes = new Map();
      let fired = 0;
      for (const rule of targets) {
        if (this.state.halted) break;
        const key = posKey(rule.market, rule.code);
        // 매도 규칙은 자동매매가 가진 수량이 있을 때만 평가
        if (RULE_TYPES[rule.type].side === 'sell' && !this.state.positions[key]?.qty) continue;
        let price = quotes.get(key);
        if (price == null) {
          try {
            const q = await this.d.getQuote(rule.market, rule.code);
            price = Number(q?.curPrice);
            if (!(price > 0)) throw new Error('현재가가 없습니다.');
            this.quoteFails = 0;
            quotes.set(key, price);
            this.lastQuotes[key] = { price, at: new Date(this.now()).toISOString() };
          } catch (e) {
            this.quoteFails++;
            this.log({ type: 'quote_error', code: rule.code, error: e.message });
            if (this.quoteFails >= QUOTE_FAIL_LIMIT) this.halt(`시세 조회가 ${QUOTE_FAIL_LIMIT}번 연속 실패했습니다. (${e.message})`);
            continue;
          }
        }
        if (RULE_TYPES[rule.type].hit(price, rule.price)) { if (this.execute(rule, price)) fired++; }
      }
      return done(fired ? `${fired}건 실행` : `${quotes.size}개 종목 확인, 조건 미충족`);
    } finally {
      this.running = false;
    }
  }

  // 조건을 만족한 규칙 실행 (모의). 실행했으면 true
  execute(rule, price) {
    const s = this.state;
    const m = rule.market;
    const side = RULE_TYPES[rule.type].side;
    const key = posKey(m, rule.code);
    const today = kstDay(this.now());
    if ((s.ordersByDay[today] || 0) >= this.maxOrdersPerDay) {
      this.halt(`하루 최대 주문 수(${this.maxOrdersPerDay}건)에 도달했습니다.`);
      return false;
    }
    const pos = s.positions[key];
    const qty = side === 'buy' ? rule.qty : (rule.qty === 0 ? pos.qty : Math.min(rule.qty, pos.qty));
    const amount = price * qty;
    const fee = amount * this.feeRate[m];

    if (side === 'buy' && amount + fee > s.cash[m] + 1e-9) {
      rule.status = 'failed';
      rule.note = `예산 부족 (필요 ${fmt(m, amount + fee)}, 남은 현금 ${fmt(m, s.cash[m])})`;
      rule.doneAt = new Date(this.now()).toISOString();
      this.save();
      this.log({ type: 'skip', ruleId: rule.id, market: m, code: rule.code, reason: rule.note });
      return false;
    }

    // 실행 전에 먼저 기록 (재시작해도 같은 규칙이 두 번 실행되지 않도록)
    rule.status = 'fired';
    rule.doneAt = new Date(this.now()).toISOString();
    s.ordersByDay = { ...Object.fromEntries(Object.entries(s.ordersByDay).filter(([d]) => d >= kstDay(this.now() - 7 * 86400_000))), [today]: (s.ordersByDay[today] || 0) + 1 };

    // 모의 체결: 현재가에 전량 체결됐다고 가정
    let realized = null;
    if (side === 'buy') {
      s.cash[m] = r2c(m, s.cash[m] - amount - fee);
      const p = pos || { market: m, code: rule.code, name: rule.name, qty: 0, avgPrice: 0 };
      p.avgPrice = (p.avgPrice * p.qty + amount) / (p.qty + qty);
      p.qty += qty;
      s.positions[key] = p;
    } else {
      s.cash[m] = r2c(m, s.cash[m] + amount - fee);
      realized = (price - pos.avgPrice) * qty - fee;
      s.realized[m] += realized;
      pos.qty -= qty;
      if (pos.qty <= 0) delete s.positions[key];
    }
    s.fees[m] += fee;
    rule.fill = { price, qty };
    this.save();
    this.log({ type: 'paper_order', ruleId: rule.id, ruleType: rule.type, market: m, code: rule.code, name: rule.name, side, qty, price,
      limitPrice: limitPrice(m, side, price), trigger: rule.price, amount: r2(amount), fee: r2(fee), realized: realized == null ? null : r2(realized), cashAfter: r2(s.cash[m]) });
    console.log(`[자동매매] 모의 ${side === 'buy' ? '매수' : '매도'} ${m} ${rule.code} ${qty}주 @ ${price}`);
    return true;
  }
}

const r2c = (m, n) => (m === 'dom' ? Math.round(n) : r2(n));
const fmt = (m, n) => (m === 'us' ? '$' + n.toFixed(2) : Math.round(n).toLocaleString('ko-KR') + '원');

module.exports = { AutoTrader, AutoTradeError, RULE_TYPES, limitPrice, krxTick };
