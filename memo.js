// 매매 메모 (왜 샀나 / 언제 틀린 것인가 / 왜 팔았나)
//
//  - 키움 API 에는 메모 기능이 없어 DATA_DIR/memos.jsonl 에 저장한다
//  - 파일에는 추가만 한다: 고치면(edit) 새 내용을 쌓고 화면에는 마지막 내용과 고친 날을 보여 준다. 이전 내용은 파일에 남는다
//  - 주문과 함께 쓴 메모는 주문이 접수된 뒤에 저장한다. 메모가 잘못됐거나 저장에 실패해도 주문을 막지 않는다
//  - 주문번호는 날마다 다시 쓰이므로 주문 시각(orderTs, 밖에서 낸 주문은 주문일 orderDate)도 맞아야 같은 주문으로 본다
//  - 챗봇은 메모를 읽기만 한다. 메모를 묻는 질문이면 내용이 외부 LLM 으로 전송된다

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const TAGS = {
  buy: ['실적', '저평가', '추세', '적립식', '뉴스', '추가매수', '기타'],
  sell: ['목표 도달', '손절', '이유가 사라짐', '돈이 필요', '불안해서'],
};
const CONTENT_KEYS = ['tag', 'why', 'wrongIf', 'exitPlan', 'asPlanned', 'lesson'];
const TEXT_MAX = 300;
const DAY_MS = 24 * 3600_000;

class MemoError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

const kstDay = (t) => new Date(new Date(t).getTime() + 9 * 3600_000).toISOString().slice(0, 10);
// 메모가 가리키는 거래일: 직접 쓴 거래일 → 주문일 → 쓴 날
const tradeDay = (m) => m.tradeDate || m.orderDate || kstDay(m.orderTs || m.ts);
const normNo = (v) => String(v ?? '').trim().replace(/^0+(?=\d)/, '');
const oneLine = (v) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '');

// 메모 내용만 골라 정리. strict 면 잘못된 값에 오류, 아니면(주문과 함께 온 메모) 버리거나 잘라서 저장
function cleanContent(side, input, strict) {
  const src = input && typeof input === 'object' ? input : {};
  const out = {};
  if (src.tag) {
    if (TAGS[side].includes(src.tag)) out.tag = src.tag;
    else if (strict) throw new MemoError('알 수 없는 태그입니다.');
  }
  for (const k of side === 'buy' ? ['why', 'wrongIf', 'exitPlan'] : ['why', 'lesson']) {
    const t = oneLine(src[k]);
    if (strict && t.length > TEXT_MAX) throw new MemoError(`한 칸에 ${TEXT_MAX}자까지 쓸 수 있습니다.`);
    if (t) out[k] = t.slice(0, TEXT_MAX);
  }
  if (side === 'sell' && typeof src.asPlanned === 'boolean') out.asPlanned = src.asPlanned;
  return Object.keys(out).length ? out : null;
}

class MemoStore {
  constructor({ mode, env = process.env } = {}) {
    this.mode = mode;
    this.dir = env.DATA_DIR || path.join(__dirname, 'data');
    this.file = path.join(this.dir, 'memos.jsonl');
  }

  // 오래된 것부터. 덧붙인 글은 각 메모의 notes 로 묶는다
  all() {
    let raw;
    try { raw = fs.readFileSync(this.file, 'utf8'); }
    catch (e) { if (e.code === 'ENOENT') return []; throw e; }
    const memos = new Map();
    for (const line of raw.split('\n')) {
      let x;
      try { x = JSON.parse(line); } catch { continue; }
      if (x.type === 'memo' && x.mode === this.mode) memos.set(x.id, { ...x, notes: [] });
      else if (x.type === 'note') memos.get(x.memoId)?.notes.push({ ts: x.ts, text: x.text });
      else if (x.type === 'edit' && memos.has(x.memoId)) {
        const m = memos.get(x.memoId);
        for (const k of CONTENT_KEYS) delete m[k];
        Object.assign(m, x.content, { editedAt: x.ts });
      }
    }
    return [...memos.values()];
  }

  // 한 종목의 메모. 거래한 날(없으면 쓴 날) 최신순, 같은 날이면 나중에 쓴 것 먼저
  forStock(market, code) {
    return this.all().filter((m) => m.market === market && m.code === code).reverse().sort((a, b) => tradeDay(b).localeCompare(tradeDay(a)));
  }

  // 주문 목록에 메모 붙이기. 이 앱 주문은 주문 시각으로, 밖에서 낸 주문은 주문일로 구분
  attach(orders) {
    const memos = this.all().filter((m) => m.ordNo);
    return orders.map((o) => ({ ...o, memo: memos.find((m) => isSameOrder(m, o)) || null }));
  }

  // 주문 접수 직후 호출. 내용이 없으면 저장하지 않고 null
  addForPlacedOrder(order, input) {
    const content = cleanContent(order.side, input, false);
    return content && this.append(order, content);
  }

  // 나중에 주문을 골라 쓰기 (주문 하나에 메모 하나)
  addForOrder(order, input) {
    const content = cleanContent(order.side, input, true);
    if (!content) throw new MemoError('메모 내용을 입력하세요.');
    if (this.attach([order])[0].memo) throw new MemoError('이미 메모가 있는 주문입니다. 그 메모를 고치거나 덧붙이세요.', 409);
    return this.append(order, content);
  }

  // 종목을 골라 직접 쓰기 (영웅문에서 거래했거나 예전에 산 종목)
  addManual(input) {
    const market = input.market === 'us' || input.market === 'dom' ? input.market : null;
    const side = input.side === 'buy' || input.side === 'sell' ? input.side : null;
    const code = String(input.code || '').trim(); // 미국 코드는 대소문자 구분
    if (!market || !side || !(market === 'dom' ? /^[0-9A-Z]{6}$/ : /^[A-Za-z0-9.]{1,12}$/).test(code)) throw new MemoError('종목 정보가 올바르지 않습니다.');
    const num = (v, label) => {
      if (v == null || v === '') return null;
      const x = Number(v);
      if (!(x > 0) || !Number.isFinite(x)) throw new MemoError(`${label}은 0보다 큰 숫자로 입력하세요.`);
      return x;
    };
    const price = num(input.price, '가격'), qty = num(input.qty, '수량');
    const tradeDate = input.tradeDate || null;
    if (tradeDate) {
      const d = /^\d{4}-\d{2}-\d{2}$/.test(tradeDate) ? new Date(tradeDate + 'T00:00:00Z') : null;
      if (!d || isNaN(d) || d.toISOString().slice(0, 10) !== tradeDate) throw new MemoError('거래일이 올바르지 않습니다.');
      if (d.getTime() > Date.now() + 9 * 3600_000) throw new MemoError('거래일은 오늘까지만 입력할 수 있습니다.');
    }
    const content = cleanContent(side, input.memo, true);
    if (!content) throw new MemoError('메모 내용을 입력하세요.');
    return this.append({ market, code, name: oneLine(input.name).slice(0, 60), side, price, qty, tradeDate }, content);
  }

  edit({ id, memo }) {
    const old = this.all().find((m) => m.id === id);
    if (!old) throw new MemoError('없는 메모입니다.', 404);
    const content = cleanContent(old.side, memo, true);
    if (!content) throw new MemoError('메모 내용을 입력하세요.');
    this.write({ type: 'edit', ts: new Date().toISOString(), memoId: id, content });
    return this.all().find((m) => m.id === id);
  }

  addNote({ id, text }) {
    const t = oneLine(text);
    if (!t) throw new MemoError('덧붙일 내용을 입력하세요.');
    if (t.length > TEXT_MAX) throw new MemoError(`한 번에 ${TEXT_MAX}자까지 쓸 수 있습니다.`);
    if (!this.all().some((m) => m.id === id)) throw new MemoError('없는 메모입니다.', 404);
    this.write({ type: 'note', ts: new Date().toISOString(), memoId: id, text: t });
    return this.all().find((m) => m.id === id);
  }

  append(o, content) {
    const memo = {
      type: 'memo', id: crypto.randomUUID(), ts: new Date().toISOString(), mode: this.mode,
      market: o.market, code: o.code, name: o.name || '', side: o.side,
      ordNo: o.ordNo || undefined, orderTs: o.orderTs || undefined, orderDate: o.orderDate || undefined, tradeDate: o.tradeDate || undefined,
      priceType: o.priceType || undefined, price: o.price || undefined, qty: o.qty || undefined,
      ...content,
    };
    this.write(memo);
    return { ...JSON.parse(JSON.stringify(memo)), notes: [] };
  }

  write(row) {
    fs.mkdirSync(this.dir, { recursive: true });
    fs.appendFileSync(this.file, JSON.stringify(row) + '\n');
  }
}

function isSameOrder(memo, o) {
  if (memo.market !== o.market || memo.code !== o.code || normNo(memo.ordNo) !== normNo(o.ordNo)) return false;
  if (o.orderTs && memo.orderTs) return memo.orderTs === o.orderTs;
  // 미국 주문은 자정 무렵 날짜가 하루 어긋날 수 있어 하루 차이까지 같은 주문으로 봄
  const day = o.orderDate || kstDay(o.orderTs || Date.now());
  return Math.abs(new Date(tradeDay(memo)) - new Date(day)) <= DAY_MS;
}

module.exports = { MemoStore, MemoError, TAGS, tradeDay, kstDay, normNo };
