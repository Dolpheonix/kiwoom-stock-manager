const test = require('node:test');
const assert = require('node:assert/strict');
const { krxSession, usSession, classifyOrderError, MarketClock } = require('../market');

const kst = (s) => new Date(`${s}+09:00`);
const kstHm = (iso) => new Date(iso).toLocaleString('sv-SE', { timeZone: 'Asia/Seoul' }).slice(0, 16); // 'YYYY-MM-DD HH:MM'

test('국내(KRX) 장 구간 — 평일', () => {
  const cases = [
    ['2026-12-28T08:19', 'closed', '장 시작 전', false, '2026-12-28 08:20'],
    ['2026-12-28T08:20', 'pre', '장전 주문 접수', true, '2026-12-28 09:00'],
    ['2026-12-28T08:45', 'pre', '장전 동시호가', true, '2026-12-28 09:00'],
    ['2026-12-28T10:00', 'open', '정규장', true, '2026-12-28 15:20'],
    ['2026-12-28T15:25', 'closing', '마감 동시호가', true, '2026-12-28 15:30'],
    ['2026-12-28T15:35', 'closed', '장 마감', false, '2026-12-28 15:40'],
    ['2026-12-28T15:50', 'after', '장후 시간외', false, '2026-12-28 16:00'],
    ['2026-12-28T16:00', 'after', '애프터마켓', null, '2026-12-28 20:00'],
    ['2026-12-28T19:59', 'after', '애프터마켓', null, '2026-12-28 20:00'],
    ['2026-12-28T20:00', 'closed', '장 마감', false, '2026-12-29 09:00'],
  ];
  for (const [t, state, label, canOrder, next] of cases) {
    const s = krxSession(kst(t));
    assert.equal(s.state, state, t);
    assert.equal(s.label, label, t);
    assert.equal(s.canOrder, canOrder, t);
    assert.equal(kstHm(s.next.at), next, t);
  }
});

test('국내(KRX) — 주말과 금요일 마감 후에는 월요일 09:00 개장', () => {
  const sun = krxSession(kst('2026-12-27T19:00'));
  assert.equal(sun.label, '휴장(주말)');
  assert.equal(sun.canOrder, false);
  assert.equal(kstHm(sun.next.at), '2026-12-28 09:00');
  const friNight = krxSession(kst('2027-01-01T23:00'));
  assert.equal(kstHm(friNight.next.at), '2027-01-04 09:00');
});

test('미국 장 구간 — 서머타임 자동 반영', () => {
  // 12월(EST): 정규장 23:30~06:00 KST
  assert.equal(usSession(kst('2026-12-28T22:45')).state, 'pre');
  assert.equal(usSession(kst('2026-12-28T23:35')).state, 'open');
  assert.equal(usSession(kst('2026-12-29T05:59')).state, 'open');
  assert.equal(usSession(kst('2026-12-29T06:01')).state, 'after');
  assert.equal(kstHm(usSession(kst('2026-12-28T22:45')).next.at), '2026-12-28 23:30');
  // 3월 서머타임(EDT): 정규장 22:30~05:00 KST
  const dst = usSession(kst('2027-03-15T22:45'));
  assert.equal(dst.state, 'open');
  assert.equal(kstHm(dst.next.at), '2027-03-16 05:00');
});

test('미국 주간거래 — 한국 시간 10:30~18:00 (서머타임 09:30~17:00)', () => {
  const cases = [
    ['2026-12-28T10:29', 'closed', '2026-12-28 23:30'], // 뉴욕 일요일 저녁, 시작 전
    ['2026-12-28T10:30', 'day', '2026-12-28 18:00'],    // 월요일 첫 주간거래
    ['2026-12-28T17:59', 'day', '2026-12-28 18:00'],
    ['2026-12-28T18:00', 'pre', '2026-12-28 23:30'],
    ['2026-12-29T10:15', 'closed', '2026-12-29 10:30'], // 애프터마켓과 주간거래 사이
    ['2027-01-01T12:00', 'day', '2027-01-01 18:00'],    // 금요일
    ['2027-01-02T10:45', 'closed', '2027-01-04 23:30'], // 토요일에는 없음
    ['2027-07-06T09:29', 'closed', '2027-07-06 09:30'], // 서머타임
    ['2027-07-06T09:30', 'day', '2027-07-06 17:00'],
    ['2027-07-06T17:00', 'pre', '2027-07-06 22:30'],
  ];
  for (const [t, state, next] of cases) {
    const s = usSession(kst(t));
    assert.equal(s.state, state, t);
    assert.equal(s.regular, false, t);
    assert.equal(kstHm(s.next.at), next, t);
  }
});

test('미국 — 프리·애프터마켓은 주문 가능 여부 불확실(null), 주말은 휴장', () => {
  assert.equal(usSession(kst('2026-12-28T19:00')).canOrder, null);
  assert.equal(usSession(kst('2026-12-29T07:00')).canOrder, null);
  const sat = usSession(kst('2026-12-27T01:00')); // 뉴욕 토요일 오전
  assert.equal(sat.label, '휴장(주말)');
  assert.equal(kstHm(sat.next.at), '2026-12-28 23:30');
});

test('MarketClock: 정규장 30분 뒤에도 오늘 일봉이 없으면 휴장으로 본다', async () => {
  const now = kst('2026-12-28T10:00'); // 월요일 정규장 60분 경과
  const stale = new MarketClock({ getChart: async () => ({ bars: [{ time: '2026-12-24' }] }) });
  const s1 = await stale.status(now);
  assert.equal(s1.krx.state, 'holiday');
  assert.equal(s1.krx.canOrder, false);

  const fresh = new MarketClock({ getChart: async () => ({ bars: [{ time: '2026-12-28' }] }) });
  assert.equal((await fresh.status(now)).krx.state, 'open');

  const broken = new MarketClock({ getChart: async () => { throw new Error('x'); } });
  assert.equal((await broken.status(now)).krx.state, 'open'); // 확인 실패 시 시간표 그대로

  let called = false;
  const early = new MarketClock({ getChart: async () => { called = true; return { bars: [] }; } });
  await early.status(kst('2026-12-28T09:10')); // 10분 경과: 아직 판단 안 함
  assert.equal(called, false);
});

test('classifyOrderError: 실제 키움 응답을 장 시간 거절로 분류', () => {
  const closed = [
    '[2000](571563:주문불가능한날입니다',
    '[2000](571489:장이 열리지않는 날입니다.)',
    '[2000](571489:문구가 달라도 번호로 판단)',
    '장 운영시간이 아닙니다',
    '장종료 되었습니다',
    '주문가능시간이 아닙니다',
    '거래일이 아닙니다',
  ];
  for (const m of closed) assert.equal(classifyOrderError(m), 'market_closed', m);
  const insufficient = ['[2000](571999:매수증거금이 부족합니다)', '주문가능금액을 초과했습니다', '[2000](800033:주문가능금액이 부족합니다)', '예수금이 부족합니다'];
  for (const m of insufficient) assert.equal(classifyOrderError(m), 'insufficient', m);
  const rejected = ['주문수량이 매매단위에 맞지 않습니다', '', null];
  for (const m of rejected) assert.equal(classifyOrderError(m), 'rejected', String(m));
});
