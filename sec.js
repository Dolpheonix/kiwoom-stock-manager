// 미국 종목의 PER·PBR·ROE: SEC 공시(XBRL)의 실적과 키움 시세로 계산한다
//
//  - 키움 API 에는 미국 종목의 이 지표가 없다
//  - SEC 는 요청에 연락처를 적도록 요구하므로 .env 의 SEC_CONTACT(이메일)가 있을 때만 쓴다. 보내는 것은 연락처와 조회할 회사뿐이다
//  - 이익은 최근 4개 분기 합(지난 회계연도 + 올해 누적 - 작년 같은 기간 누적), 자본은 최근 분기 말 기준
//  - 틀린 숫자보다 빈칸이 낫다: 달러가 아니거나 오래됐거나 시세와 앞뒤가 맞지 않으면 값을 내지 않는다

const TICKERS_URL = 'https://www.sec.gov/files/company_tickers.json';
const FACTS_URL = (cik) => `https://data.sec.gov/api/xbrl/companyfacts/CIK${String(cik).padStart(10, '0')}.json`;
const DAY_MS = 24 * 3600_000;
const GAP_MS = 150;             // 요청 간격 (SEC 제한은 초당 10회)
const COOLDOWN_MS = 10 * 60_000; // 거절당하면(403·429) 잠시 요청하지 않음
const CACHE_MAX = 500;
const QUARTER_MAX_AGE = 200;    // 분기 실적: 4분기는 연간 보고서로 나와 다음 공시까지 반년 가까이 걸릴 수 있음
const ANNUAL_MAX_AGE = 480;     // 연 1회만 공시하는 외국 기업

// 앞쪽이 우선. 회사마다 쓰는 항목이 다르다
const NET_INCOME = [['us-gaap', 'NetIncomeLossAvailableToCommonStockholdersBasic'], ['us-gaap', 'NetIncomeLoss'], ['us-gaap', 'ProfitLoss'], ['ifrs-full', 'ProfitLossAttributableToOwnersOfParent'], ['ifrs-full', 'ProfitLoss']];
const EPS = [['us-gaap', 'EarningsPerShareDiluted'], ['us-gaap', 'EarningsPerShareBasicAndDiluted'], ['ifrs-full', 'DilutedEarningsLossPerShare']];
const EQUITY = [['us-gaap', 'StockholdersEquity'], ['us-gaap', 'StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest'], ['ifrs-full', 'EquityAttributableToOwnersOfParent'], ['ifrs-full', 'Equity']];

const days = (a, b) => Math.round((new Date(b) - new Date(a)) / DAY_MS);
const near = (a, b, n) => Math.abs(days(a, b)) <= n;
const r2 = (v) => Math.round(v * 100) / 100;

// 한 항목의 달러 값을 기간순으로. 같은 기간은 나중에 제출한 값(정정, 주식 분할 반영)을 쓴다
function valuesOf(facts, [ns, tag], unit) {
  const byPeriod = new Map();
  for (const x of facts?.[ns]?.[tag]?.units?.[unit] || []) {
    if (!Number.isFinite(x.val) || !x.end) continue;
    const key = `${x.start || ''}~${x.end}`, old = byPeriod.get(key);
    if (!old || x.filed >= old.filed) byPeriod.set(key, x);
  }
  return [...byPeriod.values()].sort((a, b) => a.end.localeCompare(b.end));
}

// 최근 4개 분기 합. 계산할 수 없으면 null
function trailingYear(rows) {
  const r = rows.filter((x) => x.start);
  const year = r.filter((x) => { const d = days(x.start, x.end); return d > 340 && d < 380; }).at(-1);
  if (!year) return null;
  const later = r.filter((x) => x.end > year.end);
  if (!later.length) return { val: year.val, end: year.end, basis: 'FY' };
  const ytd = later.filter((x) => near(year.end, x.start, 7)).at(-1);
  if (!ytd || ytd.end !== later.at(-1).end) return null;
  const prior = r.find((x) => near(x.start, year.start, 7) && Math.abs(days(x.start, x.end) - days(ytd.start, ytd.end)) <= 10);
  return prior ? { val: year.val + ytd.val - prior.val, end: ytd.end, basis: 'TTM' } : null;
}

// 후보 항목 중 가장 최근 것. 날짜가 같으면 앞쪽 항목
const latest = (list) => list.filter(Boolean).reduce((a, b) => (!a || b.end > a.end ? b : a), null);

// 공시 원본(수 MB)에서 필요한 값만
function extract(json) {
  const f = json?.facts;
  return {
    income: latest(NET_INCOME.map((t) => trailingYear(valuesOf(f, t, 'USD')))),
    eps: latest(EPS.map((t) => trailingYear(valuesOf(f, t, 'USD/shares')))),
    equity: latest(EQUITY.map((t) => { const x = valuesOf(f, t, 'USD').at(-1); return x && { val: x.val, end: x.end }; })),
  };
}

const EMPTY = { per: null, pbr: null, roe: null, eps: null, bps: null };
const none = (note) => ({ ...EMPTY, note });

// 실적 + 현재가·시가총액 → 지표
function compute({ income, eps, equity }, { price, marketCap }, now = Date.now()) {
  const fresh = (x) => x && (now - new Date(x.end)) / DAY_MS <= (x.basis === 'FY' ? ANNUAL_MAX_AGE : QUARTER_MAX_AGE);
  const inc = fresh(income) ? income : null;
  // 자본은 이익과 같은 시점이면 그 기준을 따른다 (연 1회 공시 회사)
  const eq = equity && (fresh(equity) || (inc && equity.end === inc.end)) ? equity : null;
  if (!inc && !eq) return none('SEC 공시에 최근 달러 기준 실적이 없습니다.');
  if (!(price > 0) || !(marketCap > 0)) return none('시가총액을 알 수 없어 계산하지 못했습니다.');

  const shares = marketCap / price;
  let perShare = eps && inc && eps.end === inc.end ? eps.val : null;
  // 공시의 주식 수(순이익 ÷ EPS)와 시세의 주식 수가 크게 다르면 같은 증권이 아니거나(ETN, 워런트) 1주의 기준이 다른 것(ADR, 분할)
  if (perShare != null && Math.abs(perShare) >= 0.05) {
    const ratio = inc.val / perShare / shares;
    if (!(ratio > 0.6 && ratio < 1.67)) return none('공시의 주식 수와 시세가 맞지 않아 계산하지 않았습니다(ADR, 주식 분할 등).');
  }
  if (perShare == null && inc) perShare = inc.val / shares; // EPS 를 따로 공시하지 않는 회사 (예: 버크셔, 비자)

  const negativeEquity = !!eq && eq.val <= 0;
  const sameTime = inc && eq && near(inc.end, eq.end, 10);
  return {
    per: perShare > 0 ? r2(price / perShare) : null,
    pbr: eq && !negativeEquity ? r2(marketCap / eq.val) : null,
    roe: sameTime && !negativeEquity ? Math.round((inc.val / eq.val) * 1000) / 10 : null,
    eps: perShare == null ? null : r2(perShare),
    bps: eq ? r2(eq.val / shares) : null,
    asOf: (inc || eq).end, basis: inc?.basis,
    ...(negativeEquity ? { negativeEquity } : {}),
    ...(inc ? {} : { note: '최근 4개 분기 이익을 계산할 수 없어 PBR 만 냅니다(최근 상장 등).' }),
  };
}

// 키움 코드 → SEC 티커. 키움은 B주를 "BRKb" 처럼 소문자로 쓴다. 우선주 등 다른 표기는 다루지 않는다
function secTicker(code) {
  if (/^[A-Z]{1,6}$/.test(code)) return code;
  const m = /^([A-Z]{1,5})([a-c])$/.exec(code);
  return m ? `${m[1]}-${m[2].toUpperCase()}` : null;
}

class SecFundamentals {
  constructor({ contact, gapMs = GAP_MS, now = Date.now } = {}) {
    this.contact = String(contact || '').trim();
    this.enabled = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(this.contact);
    this.gapMs = gapMs;
    this.now = now;
    this.cache = new Map(); // 주소 → { at, data: Promise }
    this.queue = Promise.resolve();
    this.blockedUntil = 0;
  }

  // quote: { curPrice, marketCap }
  async get(code, quote, { isEtf = false } = {}) {
    if (!this.enabled) return none('미국 종목 지표는 .env 에 SEC_CONTACT(이메일)를 넣으면 나옵니다.');
    if (isEtf) return none('ETF 는 PER·PBR·ROE 가 제공되지 않습니다.');
    const ticker = secTicker(code);
    const ciks = await this.load(TICKERS_URL, (j) => new Map(Object.values(j || {}).map((x) => [x.ticker, x.cik_str])));
    const cik = ticker && ciks.get(ticker);
    if (!cik) return none('SEC 공시 목록에 없는 종목입니다.');
    return compute(await this.load(FACTS_URL(cik), extract), { price: quote.curPrice, marketCap: quote.marketCap }, this.now());
  }

  // 하루 동안 기억. 같은 것을 동시에 물어도 한 번만 받고, 실패는 기억하지 않는다
  load(url, parse) {
    const hit = this.cache.get(url);
    if (hit && this.now() - hit.at < DAY_MS) return hit.data;
    const data = this.request(url).then(parse);
    if (this.cache.size >= CACHE_MAX) this.cache.clear();
    this.cache.set(url, { at: this.now(), data });
    data.catch(() => { if (this.cache.get(url)?.data === data) this.cache.delete(url); });
    return data;
  }

  // 한 번에 하나씩, 간격을 두고 요청
  request(url) {
    const run = async () => {
      if (this.now() < this.blockedUntil) throw new Error('SEC 가 요청을 거절해 잠시 쉬는 중입니다.');
      try {
        const res = await fetch(url, { headers: { 'User-Agent': `stock-manager ${this.contact}` }, signal: AbortSignal.timeout(15_000) });
        if (res.status === 404) return null; // 재무 데이터가 없는 회사 (펀드 등)
        if (res.status === 403 || res.status === 429) this.blockedUntil = this.now() + COOLDOWN_MS;
        if (!res.ok) throw new Error(`SEC 조회 실패 (HTTP ${res.status})`);
        return await res.json();
      } finally { await new Promise((r) => setTimeout(r, this.gapMs)); }
    };
    const p = this.queue.then(run);
    this.queue = p.catch(() => {});
    return p;
  }
}

module.exports = { SecFundamentals, extract, compute, trailingYear, secTicker };
