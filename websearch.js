// 웹 검색 (챗봇 도구용). DeepSeek API 에는 검색 기능이 없어서 별도 검색 API 를 붙인다.
// search(query, { topic }) → [{ title, url, snippet, date }]

class WebSearch {
  constructor(name) { this.name = name; }
  async search() { throw new Error('구현 필요'); }
}

// Tavily: https://docs.tavily.com  (LLM 용 검색, 본문 요약이 함께 옴)
class TavilySearch extends WebSearch {
  constructor(apiKey) { super('Tavily'); this.apiKey = apiKey; }
  async search(query, { topic = 'general', maxResults = 5 } = {}) {
    const res = await fetch('https://api.tavily.com/search', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.apiKey}` },
      body: JSON.stringify({ query, topic: topic === 'news' ? 'news' : 'general', max_results: maxResults, search_depth: 'basic' }),
      signal: AbortSignal.timeout(15_000),
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`Tavily 오류 (HTTP ${res.status}): ${j.detail?.error || j.error || ''}`);
    return (j.results || []).map((r) => ({ title: r.title, url: r.url, snippet: clip(r.content, 600), date: r.published_date || '' }));
  }
}

// Brave Search: https://api-dashboard.search.brave.com/app/documentation
class BraveSearch extends WebSearch {
  constructor(apiKey) { super('Brave'); this.apiKey = apiKey; }
  async search(query, { topic = 'general', maxResults = 5 } = {}) {
    const kind = topic === 'news' ? 'news' : 'web';
    const url = `https://api.search.brave.com/res/v1/${kind}/search?` + new URLSearchParams({ q: query, count: String(maxResults) });
    const res = await fetch(url, {
      headers: { Accept: 'application/json', 'X-Subscription-Token': this.apiKey },
      signal: AbortSignal.timeout(15_000),
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`Brave 검색 오류 (HTTP ${res.status})`);
    const list = kind === 'news' ? j.results : j.web?.results;
    return (list || []).map((r) => ({ title: r.title, url: r.url, snippet: clip(stripTags(r.description), 600), date: r.age || r.page_age || '' }));
  }
}

const clip = (s, n) => { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n) + '…' : s; };
const stripTags = (s) => String(s || '').replace(/<[^>]+>/g, '');

// 키가 있는 쪽을 사용. 없으면 null (웹 검색 도구를 챗봇에 주지 않음)
function createWebSearch(env = process.env) {
  const pick = (env.SEARCH_PROVIDER || (env.TAVILY_API_KEY ? 'tavily' : env.BRAVE_API_KEY ? 'brave' : '')).toLowerCase();
  if (pick === 'tavily' && env.TAVILY_API_KEY) return new TavilySearch(env.TAVILY_API_KEY);
  if (pick === 'brave' && env.BRAVE_API_KEY) return new BraveSearch(env.BRAVE_API_KEY);
  return null;
}

module.exports = { WebSearch, TavilySearch, BraveSearch, createWebSearch };
