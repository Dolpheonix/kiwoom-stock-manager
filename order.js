// 주문 (국내/미국 매수·매도·취소)
//
// 안전장치
//  - ORDER_ENABLED=1 일 때만 동작 (기본 꺼짐)
//  - 주문 인증: ORDER_OTP_SECRET 이 있으면 OTP(TOTP, 한 번 쓴 번호 재사용 불가), 없으면 ORDER_PIN.
//    취소는 OTP 또는 PIN 중 설정된 것 아무거나. 5번 틀리면 30분 동안 주문 잠금
//  - 1회 한도(ORDER_MAX_KRW), 하루 누적 한도(ORDER_DAILY_MAX_KRW). 미국 주문은 환율로 원화 환산해 계산
//  - 2단계: preview(검증·금액 계산, 60초짜리 1회용 토큰 발급) → place(토큰 + OTP/PIN 으로 실행)
//  - 모든 주문/취소 시도를 DATA_DIR/orders.jsonl 에 기록
//  - 취소·정정은 이 앱에서 낸 오늘 주문만 가능. 정정은 주문과 같은 인증(OTP)과 한도 검사를 거침
//  - 체결 상태는 키움 미체결·체결 조회(ka10075/ka10076, ust21510)로 확인
//  - 챗봇에는 주문 기능을 주지 않는다 (chat.js 참고)

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { classifyOrderError } = require('./market');
const { verifyTotp, base32Decode } = require('./totp');

const PIN_FAIL_LIMIT = 5;
const PIN_LOCK_MS = 30 * 60_000;
const TOKEN_TTL_MS = 60_000;

class OrderError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

class OrderService {
  // deps: { callTr(endpoint, apiId, body), getQuote(market, code), getPortfolio(), findUsExchange(code), mode, env }
  constructor(deps) {
    this.d = deps;
    const env = deps.env || process.env;
    this.mode = deps.mode;
    this.pin = env.ORDER_PIN || '';
    this.otpSecret = (env.ORDER_OTP_SECRET || '').replace(/\s/g, '').toUpperCase();
    this.maxKrw = Number(env.ORDER_MAX_KRW) || 1_000_000;
    this.dailyMaxKrw = Number(env.ORDER_DAILY_MAX_KRW) || 3_000_000;
    this.dataDir = env.DATA_DIR || path.join(__dirname, 'data');
    this.logFile = path.join(this.dataDir, 'orders.jsonl');
    this.pending = new Map(); // token -> { order, expires }
    this.pinFails = 0;
    this.lockedUntil = 0;

    this.enabled = false;
    this.reason = '.env 에 ORDER_ENABLED=1 과 ORDER_OTP_SECRET(또는 ORDER_PIN)을 설정하면 주문할 수 있습니다.';
    let otpOk = false;
    try { otpOk = !!this.otpSecret && base32Decode(this.otpSecret).length >= 10; } catch {}
    const pinOk = /^\d{6,}$/.test(this.pin);
    this.authMode = otpOk ? 'otp' : 'pin';
    if (env.ORDER_ENABLED === '1') {
      if (this.otpSecret && !otpOk) this.reason = 'ORDER_OTP_SECRET 형식이 올바르지 않습니다. `node scripts/otp-setup.js` 로 새로 만드세요.';
      else if (!otpOk && !pinOk) this.reason = this.pin ? 'ORDER_PIN 은 6자리 이상 숫자로 정하세요.' : 'ORDER_OTP_SECRET 또는 ORDER_PIN 을 설정하세요.';
      else if (this.maxKrw > this.dailyMaxKrw) this.reason = 'ORDER_MAX_KRW 가 ORDER_DAILY_MAX_KRW 보다 큽니다.';
      else { this.enabled = true; this.reason = null; }
    }
    this.pinOk = pinOk;
    this.pinHash = crypto.createHash('sha256').update(this.pin).digest();
    // 한 번 쓴 OTP 번호는 다시 받지 않음 (재시작해도 유지)
    this.otpStateFile = path.join(this.dataDir, 'otp-state.json');
    try { this.lastOtpCounter = JSON.parse(fs.readFileSync(this.otpStateFile, 'utf8')).lastCounter || 0; } catch { this.lastOtpCounter = 0; }
  }

  status() {
    return {
      enabled: this.enabled, reason: this.reason, mode: this.mode,
      maxKrw: this.maxKrw, dailyMaxKrw: this.dailyMaxKrw,
      auth: this.authMode, cancelAuth: [this.authMode === 'otp' && 'otp', this.pinOk && 'pin'].filter(Boolean),
      usedTodayKrw: this.enabled ? this.usedTodayKrw() : 0,
      locked: this.lockedUntil > Date.now() ? Math.ceil((this.lockedUntil - Date.now()) / 60_000) : 0,
    };
  }

  // ---------- 1단계: 검증하고 예상 금액 계산 ----------
  async preview(input) {
    this.assertEnabled();
    const o = this.validate(input);
    const quote = await this.d.getQuote(o.market, o.code);
    if (!quote?.curPrice) throw new OrderError('현재가를 확인할 수 없는 종목입니다.');
    if (o.market === 'us' && quote.code) o.code = quote.code; // 시세 조회가 찾아 준 실제 코드로 주문
    o.name = quote.name || o.code;
    if (o.market === 'us') o.exchange = quote.exchange || await this.d.findUsExchange(o.code);

    const unitPrice = o.priceType === 'limit' ? o.price : quote.curPrice;
    const amount = unitPrice * o.qty;
    const portfolio = await this.d.getPortfolio().catch(() => null);
    let fx = 1;
    if (o.market === 'us') {
      fx = portfolio?.us?.summary?.fxRate;
      if (!fx) throw new OrderError('환율을 확인할 수 없어 미국 주문을 막았습니다. 잠시 후 다시 시도하세요.');
    }
    const amountKrw = Math.round(amount * fx);

    if (amountKrw > this.maxKrw) throw new OrderError(`1회 주문 한도(${won(this.maxKrw)}원)를 넘습니다. 예상 ${won(amountKrw)}원`);
    const used = this.usedTodayKrw();
    if (used + amountKrw > this.dailyMaxKrw) throw new OrderError(`오늘 주문 한도(${won(this.dailyMaxKrw)}원)를 넘습니다. 오늘 사용 ${won(used)}원, 이번 ${won(amountKrw)}원`);

    const warnings = [];
    const holdings = o.market === 'us' ? portfolio?.us?.holdings : portfolio?.domestic?.holdings;
    const held = holdings?.find((h) => h.code === o.code);
    if (o.side === 'sell') {
      if (!held) throw new OrderError('보유하지 않은 종목은 매도할 수 없습니다.');
      if (held.sellableQty != null && o.qty > held.sellableQty) throw new OrderError(`매도 가능 수량(${held.sellableQty}주)보다 많습니다.`);
    } else {
      // 주문가능금액을 넘으면 키움에 보내지 않음 (예수금 조회가 실패했으면 검사 생략)
      const cash = o.market === 'us' ? portfolio?.us?.deposit?.usdOrderable : portfolio?.domestic?.deposit?.orderable;
      if (cash != null) {
        const fmt = (v) => (o.market === 'us' ? '$' + v.toFixed(2) : won(v) + '원');
        if (amount > cash) throw new OrderError(`주문가능금액이 부족합니다. 필요 ${fmt(amount)}, 주문가능 ${fmt(cash)}.${shortfallHint(o.market, portfolio)}`);
        if (amount * (1 + FEE_MARGIN[o.market]) > cash) warnings.push(`수수료까지 더하면 주문가능금액(${fmt(cash)})을 넘을 수 있습니다. 증권사에서 거절될 수 있습니다.`);
        if (o.market === 'dom' && o.priceType === 'market') warnings.push('국내 시장가 매수는 증권사가 상한가 기준으로 증거금을 잡아서, 주문가능금액이 넉넉하지 않으면 거절될 수 있습니다.');
      }
    }
    if (o.priceType === 'market') warnings.push('시장가 주문은 현재가로 추정한 금액이며 실제 체결가는 다를 수 있습니다.');
    if (o.priceType === 'limit') {
      const gap = (o.price / quote.curPrice - 1) * 100;
      if (Math.abs(gap) >= 10) warnings.push(`지정가가 현재가와 ${gap > 0 ? '+' : ''}${gap.toFixed(1)}% 차이 납니다.`);
    }

    const token = crypto.randomBytes(16).toString('hex');
    const order = { ...o, curPrice: quote.curPrice, unitPrice, amount, amountKrw, fx };
    this.cleanPending();
    this.pending.set(token, { order, expires: Date.now() + TOKEN_TTL_MS });
    return { token, expiresIn: TOKEN_TTL_MS / 1000, order, warnings, mode: this.mode, remainingKrw: this.dailyMaxKrw - used };
  }

  // ---------- 2단계: OTP(또는 PIN) 확인 후 주문 실행 ----------
  async place({ token, code, pin }, meta = {}) {
    this.assertEnabled();
    this.checkAuth(code ?? pin, { allowPin: this.authMode === 'pin' });
    const p = this.pending.get(String(token || ''));
    this.pending.delete(String(token || ''));
    if (!p || p.expires < Date.now()) throw new OrderError('확인 시간이 지났습니다. 처음부터 다시 주문하세요.');
    const o = p.order;
    // preview 이후 다른 주문으로 한도가 찼을 수 있으니 다시 확인
    if (this.usedTodayKrw() + o.amountKrw > this.dailyMaxKrw) throw new OrderError('오늘 주문 한도를 넘습니다.');

    const { endpoint, apiId, body } = this.orderRequest(o);
    const entry = { ts: new Date().toISOString(), type: 'order', mode: this.mode, ip: meta.ip, ...pickOrder(o) };
    try {
      const r = await this.d.callTr(endpoint, apiId, body);
      const ordNo = String(r.ord_no || '').trim();
      this.log({ ...entry, ok: true, ordNo, msg: r.return_msg });
      return { ok: true, ordNo, message: r.return_msg || '주문이 접수되었습니다.', order: pickOrder(o) };
    } catch (e) {
      const msg = cleanErr(e.message);
      const reason = classifyOrderError(e.returnMsg || msg);
      // 문구로 못 알아봤어도, 장 시간표상 주문 시간이 아니면 그 사실을 함께 알려 줌
      let session = null;
      try { session = (await this.d.getMarketStatus?.())?.[o.market === 'us' ? 'us' : 'krx']; } catch {}
      this.log({ ...entry, ok: false, error: msg, returnCode: e.returnCode, reason, session: session?.label });
      let text = msg;
      if (reason === 'market_closed') text = `장 운영 시간이 아니어서 주문이 거절됐습니다.
(키움 응답: ${msg})`;
      else if (reason === 'insufficient') {
        const pf = await this.d.getPortfolio().catch(() => null);
        text = `주문가능금액(증거금)이 부족해서 거절됐습니다.${shortfallHint(o.market, pf)}
(키움 응답: ${msg})`;
      }
      else if (session && session.canOrder !== true) text = `주문이 거절됐습니다. 지금은 ${o.market === 'us' ? '미국' : '국내'} ${session.label} 상태라 장 시간 때문일 수 있습니다.
(키움 응답: ${msg})`;
      const err = new OrderError(text, 502);
      err.reason = reason;
      throw err;
    }
  }

  // ---------- 취소 (이 앱에서 낸 오늘 주문만) ----------
  async cancel({ ordNo, code, pin }, meta = {}) {
    this.assertEnabled();
    this.checkAuth(code ?? pin, { allowPin: this.pinOk, allowOtp: this.authMode === 'otp' }); // 취소는 둘 중 아무거나
    const target = this.findToday(ordNo);
    if (!target) throw new OrderError('이 앱에서 오늘 낸 주문만 취소할 수 있습니다.');
    if (target.cancelled) throw new OrderError('이미 취소한 주문입니다.');
    const cur = target.currentOrdNo; // 정정했다면 최신 주문번호

    const req = target.market === 'us'
      ? { endpoint: '/api/us/ordr', apiId: 'ust20003', body: { orig_ord_no: cur, stex_tp: target.exchange, stk_cd: target.code } }
      : { endpoint: '/api/dostk/ordr', apiId: 'kt10003', body: { dmst_stex_tp: 'KRX', orig_ord_no: cur, stk_cd: target.code, cncl_qty: '0' } }; // 0 = 잔량 전부
    const entry = { ts: new Date().toISOString(), type: 'cancel', mode: this.mode, ip: meta.ip, origOrdNo: cur, rootOrdNo: target.ordNo, market: target.market, code: target.code };
    try {
      const r = await this.d.callTr(req.endpoint, req.apiId, req.body);
      this.log({ ...entry, ok: true, ordNo: String(r.ord_no || '').trim(), msg: r.return_msg });
      this.statusCache = null;
      return { ok: true, message: r.return_msg || '취소 주문이 접수되었습니다.' };
    } catch (e) {
      const msg = cleanErr(e.message);
      this.log({ ...entry, ok: false, error: msg });
      throw new OrderError(msg, 502);
    }
  }

  todayRows() {
    const today = kstDate(new Date());
    return this.readLog().filter((x) => kstDate(new Date(x.ts)) === today && x.mode === this.mode);
  }

  // 오늘(한국 시간) 이 앱에서 낸 주문 목록 (최신순). 정정했다면 currentOrdNo·price 가 바뀐 값
  todayOrders() { return this.ordersOf(this.todayRows()); }

  // 지난 날짜에 이 앱에서 접수된 주문 (최신순). 주문번호는 날마다 다시 쓰이므로 하루씩 따로 묶는다
  pastOrders(limit = Infinity) {
    const today = kstDate(new Date()), days = new Map();
    for (const x of this.readLog()) {
      const day = kstDate(new Date(x.ts));
      if (x.mode !== this.mode || day >= today) continue;
      if (!days.has(day)) days.set(day, []);
      days.get(day).push(x);
    }
    return [...days.values()].reverse().flatMap((rows) => this.ordersOf(rows)).filter((x) => x.ok).slice(0, limit);
  }

  ordersOf(rows) {
    const cancelled = new Set(rows.filter((x) => x.type === 'cancel' && x.ok).map((x) => x.origOrdNo));
    const modifies = rows.filter((x) => x.type === 'modify' && x.ok);
    return rows.filter((x) => x.type === 'order').map((x) => {
      let cur = x.ordNo, price = x.price, modified = 0;
      const chain = [cur];
      for (let m; x.ok && (m = modifies.find((y) => y.origOrdNo === cur));) { cur = m.ordNo; price = m.price; modified++; chain.push(cur); }
      return { ...x, ip: undefined, currentOrdNo: cur, price, modified, chain, cancelled: chain.some((n) => cancelled.has(n)) };
    }).reverse();
  }

  findToday(ordNo) {
    const id = String(ordNo || '');
    return id ? this.todayOrders().find((x) => x.ordNo === id || x.chain.includes(id)) : null;
  }

  // 하루 누적 사용액: 오늘 접수된 주문(매수+매도)의 예상 금액 + 정정으로 늘어난 금액. 취소해도 되돌리지 않음(보수적으로)
  usedTodayKrw() {
    const rows = this.todayRows().filter((x) => x.ok);
    return rows.reduce((a, x) => a + (x.type === 'order' ? x.amountKrw || 0 : x.type === 'modify' ? x.amountKrwDelta || 0 : 0), 0);
  }

  // ---------- 정정 (지정가 주문의 가격, 남은 수량 전부) ----------
  async modify({ ordNo, price, code, pin }, meta = {}) {
    this.assertEnabled();
    const target = this.findToday(ordNo);
    if (!target || !target.ok) throw new OrderError('이 앱에서 오늘 낸 주문만 정정할 수 있습니다.');
    if (target.cancelled) throw new OrderError('취소한 주문은 정정할 수 없습니다.');
    if (target.priceType !== 'limit') throw new OrderError('지정가 주문만 정정할 수 있습니다.');
    const v = this.validate({ market: target.market, side: target.side, priceType: 'limit', code: target.code, qty: 1, price });
    if (v.price === target.price) throw new OrderError('지금 주문 가격과 같습니다.');

    // 남은 수량: 키움 체결 조회로 확인 (조회 실패 시 원래 수량으로 보수적으로 계산)
    const st = (await this.todayWithStatus({ fresh: true })).orders.find((x) => x.ordNo === target.ordNo)?.status;
    if (st && st.remainQty === 0) throw new OrderError(st.filledQty > 0 ? '이미 모두 체결된 주문입니다.' : '남은 수량이 없는 주문입니다.');
    const remain = st?.remainQty || target.qty;

    // 한도: 정정 후 남은 수량의 금액이 1회 한도 안이어야 하고, 늘어난 금액만큼 하루 한도를 씀
    const fx = target.amount ? target.amountKrw / target.amount : 1;
    const newKrw = Math.round(v.price * remain * fx);
    const deltaKrw = Math.max(0, Math.round((v.price - target.price) * remain * fx));
    if (newKrw > this.maxKrw) throw new OrderError(`1회 주문 한도(${won(this.maxKrw)}원)를 넘습니다. 정정 후 ${won(newKrw)}원`);
    if (this.usedTodayKrw() + deltaKrw > this.dailyMaxKrw) throw new OrderError(`오늘 주문 한도(${won(this.dailyMaxKrw)}원)를 넘습니다.`);

    this.checkAuth(code ?? pin, { allowPin: this.authMode === 'pin' }); // 주문과 같은 인증
    const cur = target.currentOrdNo;
    const req = target.market === 'us'
      ? { endpoint: '/api/us/ordr', apiId: 'ust20002', body: { orig_ord_no: cur, stex_tp: target.exchange, stk_cd: target.code, mdfy_uv: String(v.price), stop_pric: '' } }
      : { endpoint: '/api/dostk/ordr', apiId: 'kt10002', body: { dmst_stex_tp: 'KRX', orig_ord_no: cur, stk_cd: target.code, mdfy_qty: '0', mdfy_uv: String(v.price), mdfy_cond_uv: '' } }; // 0 = 잔량 전부
    const entry = { ts: new Date().toISOString(), type: 'modify', mode: this.mode, ip: meta.ip, origOrdNo: cur, rootOrdNo: target.ordNo,
      market: target.market, code: target.code, side: target.side, qty: remain, price: v.price, prevPrice: target.price, amountKrwDelta: deltaKrw };
    try {
      const r = await this.d.callTr(req.endpoint, req.apiId, req.body);
      const newNo = String(r.ord_no || '').trim();
      this.log({ ...entry, ok: true, ordNo: newNo, msg: r.return_msg });
      this.statusCache = null;
      return { ok: true, ordNo: newNo, message: r.return_msg || '정정 주문이 접수되었습니다.' };
    } catch (e) {
      const msg = cleanErr(e.message);
      this.log({ ...entry, ok: false, error: msg, reason: classifyOrderError(e.returnMsg || msg) });
      throw new OrderError(classifyOrderError(e.returnMsg || msg) === 'market_closed' ? `장 운영 시간이 아니어서 정정이 거절됐습니다.\n(키움 응답: ${msg})` : msg, 502);
    }
  }

  // ---------- 체결 상태 ----------
  // 키움 미체결·체결 조회로 오늘 주문의 상태를 붙이고, 이 앱 밖(영웅문 등)에서 낸 주문은 others 로 따로 돌려줌
  async todayWithStatus({ fresh = false } = {}) {
    const orders = this.todayOrders();
    if (fresh || !this.statusCache || Date.now() - this.statusCache.at > 10_000) {
      this.statusCache = { at: Date.now(), broker: await this.brokerToday() };
    }
    const { dom, us, errors } = this.statusCache.broker;
    const appNos = new Set();
    for (const x of this.todayRows()) for (const n of [x.ordNo, x.origOrdNo]) if (n) appNos.add(normNo(n));
    const withStatus = orders.map((o) => {
      const info = (o.market === 'us' ? us : dom).get(normNo(o.currentOrdNo));
      return { ...o, status: info ? statusOf(info, o.cancelled) : null };
    });
    const others = [...dom.values(), ...us.values()].filter((x) => !appNos.has(normNo(x.ordNo))).map((x) => ({ ...x, status: statusOf(x) }));
    return { orders: withStatus, others, errors };
  }

  async brokerToday() {
    const dom = new Map(), us = new Map(), errors = {};
    const call = (endpoint, apiId, body, opt) => this.d.callTr(endpoint, apiId, body, opt);
    const [oso, cntr, usr] = await Promise.allSettled([
      call('/api/dostk/acnt', 'ka10075', { all_stk_tp: '0', trde_tp: '0', stk_cd: '', stex_tp: '0' }, { listKey: 'oso' }),
      call('/api/dostk/acnt', 'ka10076', { stk_cd: '', qry_tp: '0', sell_tp: '0', ord_no: '', stex_tp: '0' }, { listKey: 'cntr' }),
      call('/api/us/acnt', 'ust21510', { slby_tp: '0', stex_tp: '', stk_cd: '' }),
    ]);
    // 체결 내역 먼저, 미체결 내역이 같은 주문을 더 최신 값으로 덮어씀
    if (cntr.status === 'fulfilled') for (const r of cntr.value.cntr || []) {
      const ordQty = n(r.ord_qty), remain = n(r.oso_qty);
      dom.set(normNo(r.ord_no), { market: 'dom', ordNo: String(r.ord_no).trim(), code: String(r.stk_cd || '').replace(/^A/, ''), name: (r.stk_nm || '').trim(),
        side: /매도/.test(r.io_tp_nm) ? 'sell' : 'buy', kind: (r.io_tp_nm || '').replace(/^[+-]/, ''), priceType: (r.trde_tp || '').trim(),
        ordQty, filledQty: n(r.cntr_qty), remainQty: remain, orderPrice: n(r.ord_pric), fillPrice: n(r.cntr_pric), stateText: (r.ord_stt || '').trim(), time: hms(r.ord_tm) });
    } else errors.domFills = cntr.reason?.message;
    if (oso.status === 'fulfilled') for (const r of oso.value.oso || []) {
      const ordQty = n(r.ord_qty), remain = n(r.oso_qty), filled = Math.max(0, ordQty - remain);
      dom.set(normNo(r.ord_no), { market: 'dom', ordNo: String(r.ord_no).trim(), code: String(r.stk_cd || '').replace(/^A/, ''), name: (r.stk_nm || '').trim(),
        side: /매도/.test(r.io_tp_nm) ? 'sell' : 'buy', kind: (r.io_tp_nm || '').replace(/^[+-]/, ''), priceType: (r.trde_tp || '').trim(),
        ordQty, filledQty: filled, remainQty: remain, orderPrice: n(r.ord_pric), fillPrice: filled ? n(r.cntr_tot_amt) / filled : 0, stateText: (r.ord_stt || '').trim(), time: hms(r.tm) });
    } else errors.domOpen = oso.reason?.message;
    if (usr.status === 'fulfilled') for (const r of usr.value.result_list || usr.value.result_lsit || []) { // 문서 예시에 'result_lsit' 오타가 있어 둘 다 받음
      us.set(normNo(r.ord_no), { market: 'us', ordNo: String(r.ord_no).trim(), code: String(r.stk_cd || '').trim(), name: (r.frgn_stk_nm || '').trim(),
        side: String(r.slby_tp) === '1' ? 'sell' : 'buy', kind: (r.slby_tp_nm || '').trim(), priceType: (r.frgn_trde_nm || '').trim(),
        ordQty: n(r.ord_qty), filledQty: n(r.cntr_qty), remainQty: n(r.ord_remnq), orderPrice: n(r.ord_uv), fillPrice: n(r.cntr_uv), stateText: (r.ord_stat || '').trim(), time: String(r.ord_time || '').trim() });
    } else errors.us = usr.reason?.message;
    return { dom, us, errors };
  }

  // ---------- 내부 ----------
  assertEnabled() {
    if (!this.enabled) throw new OrderError(this.reason, 403);
  }

  // 주문 인증. allowOtp/allowPin 중 하나라도 맞으면 통과. 틀린 횟수는 OTP/PIN 합산
  checkAuth(code, { allowOtp = this.authMode === 'otp', allowPin = false } = {}) {
    const now = Date.now();
    if (this.lockedUntil > now) throw new OrderError(`인증을 여러 번 틀려 주문이 ${Math.ceil((this.lockedUntil - now) / 60_000)}분 동안 잠겼습니다.`, 423);
    const c = String(code || '').trim();
    if (allowOtp && /^\d{6}$/.test(c)) {
      const counter = verifyTotp(this.otpSecret, c);
      if (counter !== null) {
        if (counter <= this.lastOtpCounter) throw new OrderError('이미 사용한 OTP 번호입니다. OTP 앱에 다음 번호가 나오면 입력하세요.', 409);
        this.lastOtpCounter = counter;
        try { fs.mkdirSync(this.dataDir, { recursive: true }); fs.writeFileSync(this.otpStateFile, JSON.stringify({ lastCounter: counter })); } catch {}
        this.pinFails = 0;
        return 'otp';
      }
    }
    if (allowPin && crypto.timingSafeEqual(crypto.createHash('sha256').update(c).digest(), this.pinHash)) { this.pinFails = 0; return 'pin'; }
    // 조사: 'OTP 번호를/가', 'PIN을/이'
    const [what, obj, subj] = allowOtp && allowPin ? ['OTP 또는 PIN', '을', '이'] : allowOtp ? ['OTP 번호', '를', '가'] : ['PIN', '을', '이'];
    this.pinFails++;
    if (this.pinFails >= PIN_FAIL_LIMIT) {
      this.lockedUntil = now + PIN_LOCK_MS; this.pinFails = 0;
      console.warn(`[경고] 주문 인증을 ${PIN_FAIL_LIMIT}번 틀려 30분 동안 주문을 잠갔습니다.`);
      throw new OrderError(`${what}${obj} ${PIN_FAIL_LIMIT}번 틀려 30분 동안 주문이 잠겼습니다.`, 423);
    }
    throw new OrderError(`${what}${subj} 틀렸습니다. (${PIN_FAIL_LIMIT - this.pinFails}번 남음)`, 401);
  }

  validate(input) {
    const market = input.market === 'us' ? 'us' : input.market === 'dom' ? 'dom' : null;
    const side = input.side === 'buy' || input.side === 'sell' ? input.side : null;
    const priceType = input.priceType === 'market' ? 'market' : input.priceType === 'limit' ? 'limit' : null;
    const rawCode = String(input.code || '').trim();
    const code = market === 'us' ? rawCode : rawCode.toUpperCase(); // 미국 코드는 대소문자 구분 (예: BRKb)
    const qty = Number(input.qty);
    if (!market || !side || !priceType) throw new OrderError('주문 정보가 올바르지 않습니다.');
    if (!(market === 'dom' ? /^[0-9A-Z]{6}$/ : /^[A-Za-z0-9.]{1,12}$/).test(code)) throw new OrderError('종목코드가 올바르지 않습니다.');
    if (!Number.isInteger(qty) || qty < 1 || qty > 1_000_000) throw new OrderError('수량은 1주 이상 정수로 입력하세요.');
    let price = null;
    if (priceType === 'limit') {
      price = Number(input.price);
      if (!(price > 0) || !isFinite(price)) throw new OrderError('가격을 입력하세요.');
      if (market === 'dom' && !Number.isInteger(price)) throw new OrderError('국내 주식 가격은 원 단위 정수로 입력하세요.');
      if (market === 'us' && Math.abs(price * 10000 - Math.round(price * 10000)) > 1e-6) throw new OrderError('미국 주식 가격은 소수 넷째 자리까지 입력할 수 있습니다.');
    }
    return { market, side, priceType, code, qty, price };
  }

  orderRequest(o) {
    if (o.market === 'dom') {
      return {
        endpoint: '/api/dostk/ordr', apiId: o.side === 'buy' ? 'kt10000' : 'kt10001',
        body: { dmst_stex_tp: 'KRX', stk_cd: o.code, ord_qty: String(o.qty), ord_uv: o.priceType === 'limit' ? String(o.price) : '', trde_tp: o.priceType === 'limit' ? '0' : '3', cond_uv: '' },
      };
    }
    const body = { stex_tp: o.exchange, stk_cd: o.code, ord_qty: String(o.qty), ord_uv: o.priceType === 'limit' ? String(o.price) : '', trde_tp: o.priceType === 'limit' ? '00' : '03' };
    if (o.side === 'sell') body.stop_pric = '';
    return { endpoint: '/api/us/ordr', apiId: o.side === 'buy' ? 'ust20000' : 'ust20001', body };
  }

  cleanPending() {
    const now = Date.now();
    for (const [k, v] of this.pending) if (v.expires < now) this.pending.delete(k);
  }

  log(entry) {
    try {
      fs.mkdirSync(this.dataDir, { recursive: true });
      fs.appendFileSync(this.logFile, JSON.stringify(entry) + '\n');
    } catch (e) {
      console.error('[오류] 주문 기록 저장 실패:', e.message);
    }
    console.log(`[주문] ${entry.type} ${entry.market} ${entry.code} ${entry.side || ''} ${entry.qty || ''} → ${entry.ok ? '접수 ' + (entry.ordNo || '') : '실패 ' + entry.error}`);
  }

  readLog() {
    try {
      return fs.readFileSync(this.logFile, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    } catch { return []; }
  }
}

// 'kt10000 조회 실패 (HTTP 200): [2000](...) 메시지' → '[2000](...) 메시지'
const cleanErr = (m) => String(m || '').replace(/^\w+ 조회 실패 \(HTTP \d+\):\s*/, '');
const won = (v) => Math.round(v).toLocaleString('ko-KR');
// 키움 숫자 문자열: '000000000005', '+74100', '1,507.70' → 절댓값
const n = (v) => { const x = Number(String(v ?? '').replace(/[,+\s]/g, '')); return Number.isFinite(x) ? Math.abs(x) : 0; };
const normNo = (v) => String(v ?? '').trim().replace(/^0+(?=\d)/, '');
const hms = (v) => { const t = String(v || '').replace(/\D/g, ''); return t.length >= 6 ? `${t.slice(0, 2)}:${t.slice(2, 4)}:${t.slice(4, 6)}` : ''; };

// 체결 상태 라벨
function statusOf(x, cancelledByApp = false) {
  let label;
  if (/거부|거절/.test(x.stateText)) label = '거부';
  else if (x.remainQty === 0 && x.filledQty > 0 && x.filledQty >= x.ordQty) label = '체결';
  else if (x.remainQty === 0 && x.filledQty > 0) label = '일부 체결 후 취소';
  else if (x.remainQty === 0 || /취소/.test(x.stateText) || cancelledByApp && x.remainQty === 0) label = '취소';
  else if (x.filledQty > 0) label = '일부 체결';
  else label = '미체결';
  return { label, ordQty: x.ordQty, filledQty: x.filledQty, remainQty: x.remainQty, fillPrice: x.fillPrice, orderPrice: x.orderPrice, stateText: x.stateText };
}
const kstDate = (d) => new Date(d.getTime() + 9 * 3600_000).toISOString().slice(0, 10);
const pickOrder = (o) => ({
  market: o.market, side: o.side, priceType: o.priceType, code: o.code, name: o.name, exchange: o.exchange,
  qty: o.qty, price: o.price, unitPrice: o.unitPrice, amount: o.amount, amountKrw: o.amountKrw,
});

// 결제 예정 대금 설명. 달러가 모자라면 원화주문 설정금에서 충당됨
function usdPendingText(d) {
  const usd = d.usd || 0, out = d.usdPendingBuy;
  if (out <= usd) return `달러 예수금 $${usd.toFixed(2)} 중 $${out.toFixed(2)}는 이미 거래한 주식의 결제 대금으로 빠져나갈 예정입니다.`;
  return `달러 예수금 $${usd.toFixed(2)}는 이미 거래한 주식의 결제 대금 $${out.toFixed(2)}에 모두 쓰이고, 모자란 $${(out - usd).toFixed(2)}는 원화주문 설정금에서 충당됩니다.`;
}

// 수수료 여유분 (대략): 국내 0.015%, 미국 0.25%
const FEE_MARGIN = { dom: 0.00015, us: 0.0025 };

// 주문가능금액이 부족할 때, 돈이 있어 보이는데 못 쓰는 이유를 알려 줌
function shortfallHint(market, p) {
  if (market === 'dom') {
    const krwForUs = p?.domestic?.deposit?.krwForUs || p?.us?.settlement?.krwOrderSet || 0;
    return krwForUs > 0 ? ` 원화 ${won(krwForUs)}원은 미국 주식 원화주문용으로 설정돼 있어 국내 주식에는 쓸 수 없습니다. 영웅문에서 해외주식 원화주문 설정을 풀어야 합니다.` : '';
  }
  const d = p?.us?.deposit;
  if (d?.usdPendingBuy > 0) return ` ${usdPendingText(d)}`;
  return '';
}

module.exports = { OrderService, OrderError };
