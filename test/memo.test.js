// 매매 메모 저장소 단위 테스트
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { MemoStore, TAGS } = require('../memo');

const makeStore = (dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memo-test-')), mode = 'real') => new MemoStore({ mode, env: { DATA_DIR: dir } });
const order = (over = {}) => ({ market: 'us', code: 'INTC', name: '인텔', side: 'buy', priceType: 'limit', price: 20, qty: 2, ordNo: '0000012', orderTs: new Date().toISOString(), ...over });
const manual = (over = {}) => ({ market: 'us', code: 'BRKb', name: '버크셔', side: 'buy', memo: { why: '저평가라고 봄' }, ...over });

test('주문 메모: 저장하고 다시 읽음, 비어 있으면 저장하지 않음', () => {
  const s = makeStore();
  assert.equal(s.addForPlacedOrder(order(), undefined), null);
  assert.equal(s.addForPlacedOrder(order(), { why: '   ' }), null);
  assert.equal(fs.existsSync(s.file), false);
  s.addForPlacedOrder(order(), { tag: '실적', why: '이익\n증가', wrongIf: '$18 아래', exitPlan: '$26', asPlanned: true });
  const [m] = makeStore(s.dir).forStock('us', 'INTC');
  assert.deepEqual([m.tag, m.why, m.wrongIf, m.exitPlan, m.price, m.qty], ['실적', '이익 증가', '$18 아래', '$26', 20, 2]);
  assert.equal(m.asPlanned, undefined); // 매도 전용 항목
});

test('주문과 함께 온 메모는 잘못돼도 오류를 내지 않음', () => {
  const s = makeStore();
  for (const bad of [null, 'text', 5, [], { tag: '없는태그' }, { why: { a: 1 } }]) assert.equal(s.addForPlacedOrder(order(), bad), null);
  assert.equal(s.addForPlacedOrder(order(), { why: 'a'.repeat(500) }).why.length, 300);
});

test('주문 구분: 번호가 같아도 시각·시장·종목이 다르면 다른 주문', () => {
  const s = makeStore();
  const o = order();
  s.addForPlacedOrder(o, { why: '처음' });
  const memoOf = (x) => s.attach([x])[0].memo?.why;
  assert.equal(memoOf(o), '처음');
  assert.equal(memoOf(order({ orderTs: '2026-01-02T00:00:00.000Z' })), undefined);
  assert.equal(memoOf({ ...o, market: 'dom' }), undefined);
  assert.equal(memoOf({ ...o, code: 'AAPL' }), undefined);
  assert.equal(memoOf({ ...o, orderTs: undefined, ordNo: '12' }), '처음'); // 밖에서 조회한 주문: 시각 없음, 앞자리 0 무시
});

test('고치기: 마지막 내용만 보이고 이전 내용은 파일에 남음', () => {
  const s = makeStore();
  const m = s.addForOrder(order(), { tag: '실적', why: '처음 생각', wrongIf: '$18 아래' });
  s.addNote({ id: m.id, text: '덧붙임' });
  const after = s.edit({ id: m.id, memo: { why: '고친 생각' } });
  assert.deepEqual([after.why, after.tag, after.wrongIf, after.price, after.notes.length], ['고친 생각', undefined, undefined, 20, 1]);
  assert.ok(after.editedAt);
  assert.match(fs.readFileSync(s.file, 'utf8'), /처음 생각/);
  assert.throws(() => s.edit({ id: m.id, memo: { why: '' } }), /내용을 입력/);
  assert.throws(() => s.edit({ id: m.id, memo: { tag: '손절' } }), /태그/); // 매수 메모에 매도 태그
  assert.throws(() => s.edit({ id: 'x', memo: { why: 'a' } }), (e) => e.status === 404);
});

test('주문 하나에 메모 하나, 덧붙이기', () => {
  const s = makeStore();
  const o = order();
  const m = s.addForOrder(o, { why: '처음 생각' });
  assert.throws(() => s.addForOrder(o, { why: '고쳐 쓰기' }), (e) => e.status === 409);
  const after = s.addNote({ id: m.id, text: '실적 발표 뒤에도 유지' });
  assert.equal(after.why, '처음 생각');
  assert.deepEqual(after.notes.map((x) => x.text), ['실적 발표 뒤에도 유지']);
  assert.throws(() => s.addNote({ id: 'x', text: 'a' }), (e) => e.status === 404);
  assert.throws(() => s.addNote({ id: m.id, text: ' ' }), /내용을 입력/);
});

test('직접 쓰기: 검증과 최신순, 미국 코드 대소문자 유지', () => {
  const s = makeStore();
  s.addManual(manual({ tradeDate: '2026-12-01', price: '480.5', qty: '1' }));
  s.addManual(manual({ side: 'sell', memo: { tag: '손절', asPlanned: false } }));
  const list = s.forStock('us', 'BRKb');
  assert.deepEqual(list.map((m) => m.side), ['sell', 'buy']);
  assert.equal(list[0].asPlanned, false);
  assert.deepEqual([list[1].tradeDate, list[1].price, list[1].qty], ['2026-12-01', 480.5, 1]);
  assert.equal(s.forStock('us', 'BRKB').length, 0);
  s.addManual(manual({ tradeDate: '2026-11-03' })); // 나중에 쓴 예전 거래는 거래일 순서로 아래에
  assert.deepEqual(s.forStock('us', 'BRKb').map((m) => m.tradeDate), [undefined, '2026-12-01', '2026-11-03']);
  assert.throws(() => s.addManual(manual({ memo: {} })), /내용을 입력/);
  assert.throws(() => s.addManual(manual({ memo: { tag: '손절' } })), /태그/); // 매도 태그
  assert.throws(() => s.addManual(manual({ memo: { why: 'a'.repeat(301) } })), /300자/);
  assert.throws(() => s.addManual(manual({ market: 'dom' })), /종목 정보/);
  assert.throws(() => s.addManual(manual({ price: -1 })), /가격/);
  assert.throws(() => s.addManual(manual({ tradeDate: '2026-02-30' })), /거래일/);
  assert.throws(() => s.addManual(manual({ tradeDate: '2999-01-01' })), /오늘까지/);
});

test('모의투자와 실전투자 메모를 섞지 않고, 깨진 줄은 건너뜀', () => {
  const s = makeStore();
  s.addManual(manual());
  fs.appendFileSync(s.file, '{깨진 줄\n');
  const mock = makeStore(s.dir, 'mock');
  assert.equal(mock.forStock('us', 'BRKb').length, 0);
  mock.addManual(manual());
  assert.equal(s.forStock('us', 'BRKb').length, 1);
});

test('화면의 태그 목록이 서버와 같음', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const block = html.match(/const MEMO_TAGS = (\{[\s\S]*?\n\});/)[1];
  assert.deepEqual(new Function(`return ${block}`)(), TAGS);
});
