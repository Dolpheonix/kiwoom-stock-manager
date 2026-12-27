// LLM 공급자와 웹 검색: fetch 를 가짜로 바꿔 요청 형식과 응답 해석을 확인
const test = require('node:test');
const assert = require('node:assert/strict');
const { DeepSeekProvider, OpenAIProvider, createProvider } = require('../llm');
const { TavilySearch, BraveSearch, createWebSearch } = require('../websearch');

const realFetch = globalThis.fetch;
test.afterEach(() => { globalThis.fetch = realFetch; });

const sse = (chunks) => new Response(chunks.map((c) => `data: ${typeof c === 'string' ? c : JSON.stringify(c)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });

test('createProvider: 키와 CHAT_PROVIDER 로 공급자 선택', () => {
  assert.equal(createProvider({}), null);
  assert.equal(createProvider({ DEEPSEEK_API_KEY: 'k' }).name, 'DeepSeek');
  assert.equal(createProvider({ OPENAI_API_KEY: 'k' }).name, 'OpenAI');
  assert.equal(createProvider({ DEEPSEEK_API_KEY: 'a', OPENAI_API_KEY: 'b', CHAT_PROVIDER: 'openai' }).name, 'OpenAI');
  assert.equal(createProvider({ DEEPSEEK_API_KEY: 'a', CHAT_MODEL: 'deepseek-reasoner' }).model, 'deepseek-reasoner');
  assert.throws(() => createProvider({ CHAT_PROVIDER: 'gemini', DEEPSEEK_API_KEY: 'a' }), /지원하지 않습니다/);
  assert.throws(() => createProvider({ CHAT_PROVIDER: 'openai', DEEPSEEK_API_KEY: 'a' }), /OPENAI_API_KEY/);
});

test('요청 형식: DeepSeek 는 max_tokens·temperature, OpenAI 는 max_completion_tokens 만', () => {
  const tools = [{ type: 'function', function: { name: 't' } }];
  const ds = new DeepSeekProvider({ apiKey: 'k' }).buildBody({ messages: [], tools });
  assert.equal(ds.model, 'deepseek-chat');
  assert.equal(ds.max_tokens, 1500);
  assert.equal(ds.temperature, 0.3);
  assert.equal(ds.tool_choice, 'auto');
  const oa = new OpenAIProvider({ apiKey: 'k', model: 'gpt-x' }).buildBody({ messages: [] });
  assert.equal(oa.max_tokens, undefined);
  assert.equal(oa.temperature, undefined);
  assert.equal(oa.max_completion_tokens, 6000);
  assert.equal(oa.tools, undefined);
});

test('스트리밍: 글자와 나눠서 온 tool_calls 를 조립', async () => {
  let req;
  globalThis.fetch = async (url, opts) => {
    req = { url, opts };
    return sse([
      { choices: [{ delta: { reasoning_content: '생각' } }] },
      { choices: [{ delta: { content: '안녕' } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, id: 'a', function: { name: 'get_', arguments: '{"co' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { name: 'quote', arguments: 'de":"1"}' } }, { index: 1, id: 'b', function: { name: 'x', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] },
      '[DONE]',
    ]);
  };
  const p = new DeepSeekProvider({ apiKey: 'sk-test', baseUrl: 'http://fake/' });
  const events = [];
  for await (const e of p.stream({ messages: [{ role: 'user', content: 'hi' }] })) events.push(e);

  assert.equal(req.url, 'http://fake/chat/completions');
  assert.equal(req.opts.headers.Authorization, 'Bearer sk-test');
  assert.deepEqual(events.filter((e) => e.type === 'text').map((e) => e.delta), ['안녕']);
  const done = events.at(-1);
  assert.equal(done.finishReason, 'tool_calls');
  assert.deepEqual(done.toolCalls.map((c) => [c.id, c.function.name, c.function.arguments]), [['a', 'get_quote', '{"code":"1"}'], ['b', 'x', '{}']]);
  // DeepSeek 는 도구 호출 때 reasoning_content 를 다시 넣어 줌
  assert.equal(done.message.reasoning_content, '생각');
});

test('OpenAI 는 reasoning_content 를 대화에 넣지 않음', async () => {
  globalThis.fetch = async () => sse([{ choices: [{ delta: { reasoning_content: 'r', tool_calls: [{ index: 0, id: 'a', function: { name: 'x', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] }, '[DONE]']);
  const events = [];
  for await (const e of new OpenAIProvider({ apiKey: 'k' }).stream({ messages: [] })) events.push(e);
  assert.equal(events.at(-1).message.reasoning_content, undefined);
});

test('오류 응답은 상태 코드와 메시지로 예외', async () => {
  globalThis.fetch = async () => new Response(JSON.stringify({ error: { message: 'Invalid API key' } }), { status: 401 });
  const it = new DeepSeekProvider({ apiKey: 'k' }).stream({ messages: [] });
  await assert.rejects(it.next(), /DeepSeek 응답 오류 \(HTTP 401\): Invalid API key/);
});

test('웹 검색: 키로 선택, Tavily/Brave 응답 해석', async () => {
  assert.equal(createWebSearch({}), null);
  assert.equal(createWebSearch({ TAVILY_API_KEY: 't' }).name, 'Tavily');
  assert.equal(createWebSearch({ BRAVE_API_KEY: 'b' }).name, 'Brave');

  const reqs = [];
  globalThis.fetch = async (url, opts = {}) => {
    reqs.push({ url: String(url), opts });
    if (String(url).includes('tavily')) return Response.json({ results: [{ title: 'T', url: 'https://t', content: 'x'.repeat(700), published_date: '2026-12-26' }] });
    if (String(url).includes('/news/')) return Response.json({ results: [{ title: 'N', url: 'https://n', description: '<b>뉴스</b>', age: '1h' }] });
    return Response.json({ web: { results: [{ title: 'W', url: 'https://w', description: '웹' }] } });
  };
  const t = await new TavilySearch('tvly').search('엔비디아', { topic: 'news' });
  assert.equal(t[0].snippet.length, 601); // 600자 + …
  assert.deepEqual(JSON.parse(reqs[0].opts.body), { query: '엔비디아', topic: 'news', max_results: 5, search_depth: 'basic' });
  assert.equal(reqs[0].opts.headers.Authorization, 'Bearer tvly');
  const n = await new BraveSearch('bk').search('하이닉스', { topic: 'news' });
  assert.deepEqual(n[0], { title: 'N', url: 'https://n', snippet: '뉴스', date: '1h' });
  assert.equal(reqs[1].opts.headers['X-Subscription-Token'], 'bk');
  assert.match(reqs[1].url, /\/news\/search\?q=/);
  const w = await new BraveSearch('bk').search('하이닉스');
  assert.equal(w[0].title, 'W');
});

test('OpenAI: 도구와 추론이 충돌하는 모델은 reasoning_effort=none 으로 한 번 다시 보내고 유지', async () => {
  const bodies = [];
  const conflict = "On this model, function tools conflict with the default 'reasoning_effort' in Chat Completions.";
  globalThis.fetch = async (url, init) => {
    const b = JSON.parse(init.body);
    bodies.push(b);
    if (b.reasoning_effort !== 'none') return new Response(JSON.stringify({ error: { message: conflict } }), { status: 400 });
    return sse([{ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] }, '[DONE]']);
  };
  const p = new OpenAIProvider({ apiKey: 'k' });
  const run = async () => { const ev = []; for await (const e of p.stream({ messages: [] })) ev.push(e); return ev; };
  assert.equal((await run())[0].delta, 'ok');
  assert.deepEqual(bodies.map((b) => b.reasoning_effort), [undefined, 'none']);
  await run(); // 다음 요청은 처음부터 none
  assert.deepEqual(bodies.map((b) => b.reasoning_effort), [undefined, 'none', 'none']);
});

test('OpenAI: 다시 보내도 실패하면 그 오류를 알리고, 다른 400 은 다시 보내지 않음', async () => {
  let n = 0;
  globalThis.fetch = async () => { n++; return new Response(JSON.stringify({ error: { message: "bad 'reasoning_effort'" } }), { status: 400 }); };
  await assert.rejects(new OpenAIProvider({ apiKey: 'k' }).stream({ messages: [] }).next(), /HTTP 400\): bad 'reasoning_effort'/);
  assert.equal(n, 2);
  n = 0;
  globalThis.fetch = async () => { n++; return new Response(JSON.stringify({ error: { message: 'bad model' } }), { status: 400 }); };
  await assert.rejects(new OpenAIProvider({ apiKey: 'k' }).stream({ messages: [] }).next(), /bad model/);
  assert.equal(n, 1);
});

test('CHAT_REASONING_EFFORT 는 OpenAI 요청에만 들어감', () => {
  assert.equal(createProvider({ OPENAI_API_KEY: 'k', CHAT_REASONING_EFFORT: 'Low' }).buildBody({ messages: [] }).reasoning_effort, 'low');
  assert.equal(createProvider({ OPENAI_API_KEY: 'k' }).buildBody({ messages: [] }).reasoning_effort, undefined);
  assert.equal(createProvider({ DEEPSEEK_API_KEY: 'k', CHAT_REASONING_EFFORT: 'low' }).buildBody({ messages: [] }).reasoning_effort, undefined);
});
