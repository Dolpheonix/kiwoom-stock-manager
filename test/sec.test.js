// 미국 종목 지표: SEC 공시 해석과 계산. SEC 요청은 모두 가짜
const test = require('node:test');
const assert = require('node:assert/strict');
const { SecFundamentals, extract, compute, secTicker } = require('../sec');

const NOW = Date.parse('2027-01-02T00:00:00Z');
const p = (start, end, val, filed = end) => ({ start, end, val, filed });
const at = (end, val, filed = end) => ({ end, val, filed });
const facts = (tags, ns = 'us-gaap', cur = 'USD') => ({ facts: { [ns]: Object.fromEntries(Object.entries(tags).map(([k, v]) => [k, { units: { [/PerShare/.test(k) ? `${cur}/shares` : cur]: v } }])) } });
// 2025 회계연도 + 2026년 9개월 누적 + 2025년 9개월 누적 (분기 단독 값도 섞어 둠)
const flow = (fy, ytd, prior) => [p('2025-01-01', '2025-09-30', prior), p('2025-01-01', '2025-12-31', fy), p('2026-07-01', '2026-09-30', 1), p('2026-01-01', '2026-09-30', ytd)];
const calc = (json, q = { price: 100, marketCap: 10_000 }) => compute(extract(json), q, NOW); // 100주

test('최근 4개 분기: 지난 회계연도 + 올해 누적 - 작년 누적', () => {
  const r = calc(facts({ NetIncomeLoss: flow(400, 450, 350), EarningsPerShareDiluted: flow(4, 4.5, 3.5), StockholdersEquity: [at('2025-12-31', 1000), at('2026-09-30', 2000)] }));
  assert.deepEqual(r, { per: 20, pbr: 5, roe: 25, eps: 5, bps: 20, asOf: '2026-09-30', basis: 'TTM' });
});

test('같은 기간은 나중에 제출한 값 사용 (정정·분할 반영)', () => {
  const r = calc(facts({ NetIncomeLoss: [p('2025-10-01', '2026-09-30', 999, '2026-10-01'), p('2025-10-01', '2026-09-30', 500, '2026-11-01')] }));
  assert.deepEqual([r.per, r.basis], [20, 'FY']);
});

test('적자는 PER 만 비우고, 자본이 마이너스면 PBR·ROE 를 비움', () => {
  const loss = calc(facts({ NetIncomeLoss: flow(-400, -450, -350), EarningsPerShareDiluted: flow(-4, -4.5, -3.5), StockholdersEquity: [at('2026-09-30', 2000)] }));
  assert.deepEqual([loss.per, loss.eps, loss.roe, loss.pbr], [null, -5, -25, 5]);
  const neg = calc(facts({ NetIncomeLoss: flow(400, 450, 350), StockholdersEquity: [at('2026-09-30', -300)] }));
  assert.deepEqual([neg.per, neg.pbr, neg.roe, neg.negativeEquity], [20, null, null, true]);
});

test('자본: 오래된 항목 대신 최근까지 보고한 항목', () => {
  const r = calc(facts({ NetIncomeLoss: flow(400, 450, 350), StockholdersEquity: [at('2011-09-30', 10)], StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest: [at('2026-09-30', 2500)] }));
  assert.equal(r.pbr, 4);
});

test('최근 상장: 연간 이익이 없으면 PBR 만', () => {
  const r = calc(facts({ NetIncomeLoss: [p('2025-01-01', '2025-09-30', -10), p('2026-01-01', '2026-09-30', 20)], StockholdersEquity: [at('2026-09-30', 2000)] }));
  assert.deepEqual([r.per, r.eps, r.roe, r.pbr], [null, null, null, 5]);
  assert.match(r.note, /PBR 만/);
});

test('틀린 값 대신 빈칸: 오래된 공시, 달러가 아닌 공시, 주식 수 불일치, 작년 누적 없음', () => {
  const old = [p('2024-01-01', '2024-12-31', 500)];
  assert.match(calc(facts({ ProfitLossAttributableToOwnersOfParent: old, EquityAttributableToOwnersOfParent: [at('2024-12-31', 2000)] }, 'ifrs-full')).note, /최근 달러 기준/);
  assert.match(calc(facts({ NetIncomeLoss: flow(400, 450, 350) }, 'us-gaap', 'EUR')).note, /최근 달러 기준/);
  const adr = calc(facts({ NetIncomeLoss: flow(400, 450, 350), EarningsPerShareDiluted: flow(0.8, 0.9, 0.7), StockholdersEquity: [at('2026-09-30', 2000)] })); // ADR 1주 = 5주
  assert.equal(adr.pbr, null);
  assert.match(adr.note, /주식 수/);
  const noPrior = calc(facts({ NetIncomeLoss: flow(400, 450, 350).slice(1), StockholdersEquity: [at('2026-09-30', 2000)] }));
  assert.deepEqual([noPrior.per, noPrior.pbr], [null, 5]);
  assert.match(calc({}).note, /없습니다/);
  assert.match(calc(null).note, /없습니다/); // 404
});

test('키움 코드 → SEC 티커', () => {
  assert.deepEqual(['NVDA', 'BRKb', 'BACpK', 'A.B'].map(secTicker), ['NVDA', 'BRK-B', null, null]);
});

test('SEC 요청: 연락처가 있을 때만, 하루 기억, 거절되면 쉼', async (t) => {
  const real = globalThis.fetch;
  t.after(() => { globalThis.fetch = real; });
  let now = NOW, status = 200, calls = [];
  globalThis.fetch = async (url, opt) => {
    calls.push([url, opt.headers['User-Agent']]);
    return new Response(JSON.stringify(/tickers/.test(url) ? { 0: { ticker: 'AAA', cik_str: 7 } } : facts({ NetIncomeLoss: flow(400, 450, 350) })), { status });
  };
  const q = { curPrice: 100, marketCap: 10_000 };
  assert.match((await new SecFundamentals({ contact: '' }).get('AAA', q)).note, /SEC_CONTACT/);
  assert.match((await new SecFundamentals({ contact: 'not-email' }).get('AAA', q)).note, /SEC_CONTACT/);
  assert.equal(calls.length, 0);

  const sec = new SecFundamentals({ contact: 'a@example.com', gapMs: 0, now: () => now });
  const [a, b] = await Promise.all([sec.get('AAA', q), sec.get('AAA', { ...q, curPrice: 50, marketCap: 5_000 })]);
  assert.deepEqual([a.per, b.per], [20, 10]); // 공시는 한 번만 받고 시세는 그때그때 반영
  assert.equal(calls.length, 2);
  assert.match((await sec.get('AAA', q, { isEtf: true })).note, /ETF/);
  assert.equal(calls.length, 2);

  now += 25 * 3600_000; status = 429;
  await assert.rejects(sec.get('AAA', q), /HTTP 429/);
  await assert.rejects(sec.get('AAA', q), /쉬는 중/);
  assert.equal(calls.length, 3);
  now += 11 * 60_000; status = 200;
  assert.equal((await sec.get('AAA', q)).per, 20);
});
