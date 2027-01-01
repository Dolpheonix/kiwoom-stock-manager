// 장 운영 상태 (국내 KRX / 미국)
//
// 키움 REST API 에는 장 상태나 휴장일을 알려 주는 조회 TR 이 없어서
//  1) 시간표로 장 구간을 계산하고 (미국은 뉴욕 시간대라 서머타임 자동 반영)
//  2) 정규장 시간인데 오늘 일봉이 생기지 않았으면 '휴장으로 보임' 으로 바꾼다 (공휴일 대응)
// 조기 폐장, 임시 휴장, 개장 지연은 반영하지 못한다.

const HOLIDAY_CHECK_AFTER_MIN = 30;   // 정규장 시작 후 이만큼 지나야 휴장 판단
const HOLIDAY_CHECK_TTL = 10 * 60_000; // 일봉 확인 주기

class MarketClock {
  // deps: { getChart(market, code, period) }  (휴장 판단용, 없으면 시간표만 사용)
  constructor(deps = {}) {
    this.d = deps;
    this.holidayCache = { dom: { at: 0, date: null, lastBar: null }, us: { at: 0, date: null, lastBar: null } };
  }

  async status(now = new Date()) {
    const krx = krxSession(now);
    const us = usSession(now);
    await Promise.all([this.applyHoliday('dom', krx, now), this.applyHoliday('us', us, now)]);
    return { now: now.toISOString(), krx, us };
  }

  // 정규장 시간인데 오늘 날짜 일봉이 없으면 휴장으로 판단
  async applyHoliday(market, s, now) {
    if (!this.d.getChart || !s.regular || s.minutesSinceOpen < HOLIDAY_CHECK_AFTER_MIN) return;
    const c = this.holidayCache[market];
    try {
      if (c.date !== s.date || Date.now() - c.at > HOLIDAY_CHECK_TTL) {
        const res = await this.d.getChart(market, market === 'us' ? 'SPY' : '005930', 'D');
        const bars = res.bars || [];
        Object.assign(c, { at: Date.now(), date: s.date, lastBar: bars.length ? String(bars[bars.length - 1].time) : null });
      }
      if (c.lastBar && c.lastBar < s.date) {
        Object.assign(s, { state: 'holiday', label: '휴장으로 보임', open: false, canOrder: false, regular: false,
          note: `정규장 시간이지만 오늘(${s.date}) 거래가 없습니다. 공휴일로 보입니다.` });
      }
    } catch { /* 확인 실패 시 시간표 결과 그대로 */ }
  }
}

// ---------- 국내 (KRX, 한국 시간) ----------
// 시간표 출처: 키움 이용가이드 '주식시장별매매' (2027-01-01 확인)
// 정규장 주문은 08:20~15:30 에 접수한다. 애프터마켓(16:00~20:00, 2026-09-14 개설)은 지정가를 받지만
// 이 앱의 주문이 접수되는지는 확인하지 못해 canOrder 를 null(불확실)로 둔다.
function krxSession(now) {
  const t = zoned(now, 'Asia/Seoul');
  const m = t.hour * 60 + t.minute;
  const weekend = t.weekday === 0 || t.weekday === 6;
  const at = (hh, mm, addDays = 0) => zonedToDate(t.year, t.month, t.day + addDays, hh, mm, 'Asia/Seoul');
  const base = { market: 'dom', date: ymd(t), minutesSinceOpen: m - 540 };
  const nextOpen = () => {
    let add = 1;
    while ([0, 6].includes((t.weekday + add) % 7)) add++;
    return at(9, 0, weekend || m >= 540 ? add : 0);
  };
  if (weekend) return { ...base, state: 'closed', label: '휴장(주말)', open: false, regular: false, canOrder: false, next: { label: '개장', at: nextOpen() } };
  const seg = [
    [0, 500, 'closed', '장 시작 전', false, false, { label: '주문 접수', at: at(8, 20) }],
    [500, 510, 'pre', '장전 주문 접수', false, true, { label: '개장', at: at(9, 0) }],
    [510, 540, 'pre', '장전 동시호가', false, true, { label: '개장', at: at(9, 0) }],
    [540, 920, 'open', '정규장', true, true, { label: '마감 동시호가', at: at(15, 20) }],
    [920, 930, 'closing', '마감 동시호가', true, true, { label: '마감', at: at(15, 30) }],
    [930, 940, 'closed', '장 마감', false, false, { label: '장후 시간외', at: at(15, 40) }],
    [940, 960, 'after', '장후 시간외', false, false, { label: '애프터마켓', at: at(16, 0) }],
    [960, 1200, 'after', '애프터마켓', false, null, { label: '애프터 종료', at: at(20, 0) }],
    [1200, 1440, 'closed', '장 마감', false, false, null],
  ].find(([a, b]) => m >= a && m < b);
  const [, , state, label, regular, canOrder, next] = seg;
  const note = canOrder === null ? '애프터마켓은 시장가 주문을 받지 않습니다. 지정가도 이 앱에서 접수되는지는 확인되지 않았습니다.'
    : state === 'after' ? '시간외 주문 유형은 이 앱에서 지원하지 않습니다.' : undefined;
  return { ...base, state, label, open: state !== 'closed', regular, canOrder, next: next || { label: '개장', at: nextOpen() }, note };
}

// ---------- 미국 (뉴욕 시간) ----------
// 정규장 09:30~16:00, 프리마켓 04:00~09:30, 애프터마켓 16:00~20:00 (뉴욕 시간)
// 주간거래: 전날 20:30~04:00 (한국 시간 10:30~18:00, 서머타임 09:30~17:00. 키움 해외주식 FAQ, 2027-01-01 확인)
// 거래일 기준이라 일요일 저녁에 시작하고 금요일 저녁에는 없다.
function usSession(now) {
  const tz = 'America/New_York';
  const t = zoned(now, tz);
  const m = t.hour * 60 + t.minute;
  const weekend = t.weekday === 0 || t.weekday === 6;
  const at = (hh, mm, addDays = 0) => zonedToDate(t.year, t.month, t.day + addDays, hh, mm, tz);
  const base = { market: 'us', date: ymd(t), minutesSinceOpen: m - 570 };
  const nextOpen = () => {
    let add = 1;
    while ([0, 6].includes((t.weekday + add) % 7)) add++;
    return at(9, 30, weekend || m >= 570 ? add : 0);
  };
  const ext = '정규장 밖에서는 거래가 적어 가격 차이가 클 수 있습니다. 이 앱의 주문이 이 시간에 접수되는지는 확인되지 않았습니다.';
  const day = (addDays) => ({ ...base, state: 'day', label: '주간거래', open: true, regular: false, canOrder: null, note: ext, next: { label: '프리마켓', at: at(4, 0, addDays) } });
  if (m >= 1230 && t.weekday <= 4) return day(1);  // 일~목요일 저녁 = 다음 거래일의 주간거래
  if (weekend) return { ...base, state: 'closed', label: '휴장(주말)', open: false, regular: false, canOrder: false, next: { label: '정규장 개장', at: nextOpen() } };
  if (m < 240) return day(0);
  if (m < 570) return { ...base, state: 'pre', label: '프리마켓', open: true, regular: false, canOrder: null, note: ext, next: { label: '정규장 개장', at: at(9, 30) } };
  if (m < 960) return { ...base, state: 'open', label: '정규장', open: true, regular: true, canOrder: true, next: { label: '마감', at: at(16, 0) } };
  if (m < 1200) return { ...base, state: 'after', label: '애프터마켓', open: true, regular: false, canOrder: null, note: ext, next: { label: '애프터 종료', at: at(20, 0) } };
  const next = t.weekday === 5 ? { label: '정규장 개장', at: nextOpen() } : { label: '주간거래', at: at(20, 30) };
  return { ...base, state: 'closed', label: '장 마감', open: false, regular: false, canOrder: false, next };
}

// ---------- 시간대 도우미 ----------
const WD = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
function zoned(date, timeZone) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric', weekday: 'short',
  }).formatToParts(date).map((p) => [p.type, p.value]));
  return { year: +parts.year, month: +parts.month, day: +parts.day, hour: +parts.hour, minute: +parts.minute, second: +parts.second, weekday: WD[parts.weekday] };
}
// 해당 시간대의 벽시계 시각 → Date (서머타임 반영)
function zonedToDate(y, mo, d, h, mi, timeZone) {
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  const offset = (ms) => { const z = zoned(new Date(ms), timeZone); return Date.UTC(z.year, z.month - 1, z.day, z.hour, z.minute) - Math.floor(ms / 60_000) * 60_000; };
  let ts = guess - offset(guess);
  ts = guess - offset(ts);
  return new Date(ts).toISOString();
}
const ymd = (t) => `${t.year}-${String(t.month).padStart(2, '0')}-${String(t.day).padStart(2, '0')}`;

// ---------- 주문 거절 사유 분류 ----------
// 키움은 장 시간 거절에 대한 별도 오류코드를 문서화하지 않았고 return_msg 문구로만 알려준다.
// 그래서 문구로 추정하고, 실제 문구는 주문 기록(orders.jsonl)에 남겨 나중에 보완한다.
// 실제로 확인한 응답 (괄호 안 숫자는 키움 내부 메시지 번호로 보임, 문서에는 없음):
//   [2000](571563:주문불가능한날입니다          (주말 국내 주문)
//   [2000](571489:장이 열리지않는 날입니다.     (주말 국내 주문)
const MARKET_CLOSED_CODES = new Set(['571489', '571563']);
const MARKET_CLOSED_RE = /장\s*(종료|마감|운영|시작\s*전|개시\s*전)|장이?\s*열리지\s*않|열리지\s*않는\s*날|개장일이\s*아|주문\s*(가능\s*)?시간|주문\s*불\s*가능한?\s*(날|일|시간)|거래\s*(시간|일이\s*아)|매매\s*시간|영업일이\s*아|휴장|장중이\s*아|접수\s*시간|시간외/;
// 증거금·주문가능금액 부족
const INSUFFICIENT_RE = /증거금|주문\s*가능\s*(금액|현금)|(예수금|잔고|금액|현금|잔액)\s*(이|가)?\s*부족|부족\s*(금액|증거금)/;

function classifyOrderError(msg) {
  const s = String(msg || '');
  const code = /\((\d{5,7}):/.exec(s)?.[1]; // "[2000](571489:..." 의 571489
  if ((code && MARKET_CLOSED_CODES.has(code)) || MARKET_CLOSED_RE.test(s)) return 'market_closed';
  if (INSUFFICIENT_RE.test(s)) return 'insufficient';
  return 'rejected';
}

module.exports = { MarketClock, krxSession, usSession, classifyOrderError };
