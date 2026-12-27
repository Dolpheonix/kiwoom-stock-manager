// LLM 공급자: OpenAI Chat Completions 호환 API (DeepSeek, OpenAI)
// 외부 패키지 없이 fetch + SSE 스트리밍으로 구현한다.
//
// provider.stream({ messages, tools, signal }) 는 아래 이벤트를 차례로 내보낸다.
//   { type: 'text', delta }                         답변 글자
//   { type: 'done', finishReason, message }         한 번의 응답 끝. message 는 대화에 다시 넣을 assistant 메시지
//                                                   (tool_calls 가 있으면 도구를 실행한 뒤 다시 호출해야 함)

class ChatProvider {
  constructor({ name, baseUrl, apiKey, model, maxTokens = 1500 }) {
    if (!apiKey) throw new Error(`${name} API 키가 없습니다.`);
    this.name = name;
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.apiKey = apiKey;
    this.model = model;
    this.maxTokens = maxTokens;
  }

  // 공급자마다 다른 요청 옵션은 하위 클래스에서 바꾼다
  buildBody({ messages, tools }) {
    const body = { model: this.model, messages, stream: true, max_tokens: this.maxTokens, temperature: 0.3 };
    if (tools?.length) { body.tools = tools; body.tool_choice = 'auto'; }
    return body;
  }

  // 도구 호출 루프에서 다음 요청에 다시 넣을 assistant 메시지
  assistantMessage({ content, toolCalls }) {
    const msg = { role: 'assistant', content: content || null };
    if (toolCalls.length) msg.tool_calls = toolCalls;
    return msg;
  }

  // 오류 응답을 보고 요청을 고쳐 한 번 더 보낼 수 있으면 고친 body 를, 아니면 null 을 돌려준다
  retryBody() { return null; }

  async *stream({ messages, tools, signal }) {
    const send = (body) => fetch(`${this.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.apiKey}` },
      body: JSON.stringify(body),
      signal,
    });
    const errorOf = async (r) => {
      const text = await r.text().catch(() => '');
      try { return String(JSON.parse(text).error?.message || text); } catch { return text; }
    };
    let body = this.buildBody({ messages, tools });
    let res = await send(body);
    if (!res.ok) {
      let msg = await errorOf(res);
      const fixed = this.retryBody({ body, status: res.status, message: msg });
      if (fixed) {
        res = await send(fixed);
        if (!res.ok) msg = await errorOf(res);
      }
      if (!res.ok) throw new Error(`${this.name} 응답 오류 (HTTP ${res.status}): ${msg.slice(0, 300)}`);
    }

    let content = '';
    let reasoning = '';
    let finishReason = null;
    const calls = []; // index -> { id, type, function: { name, arguments } }

    for await (const data of sseData(res.body)) {
      if (data === '[DONE]') break;
      let chunk;
      try { chunk = JSON.parse(data); } catch { continue; }
      const choice = chunk.choices?.[0];
      if (!choice) continue;
      const d = choice.delta || {};
      if (d.reasoning_content) reasoning += d.reasoning_content;
      if (d.content) { content += d.content; yield { type: 'text', delta: d.content }; }
      for (const tc of d.tool_calls || []) {
        const i = tc.index ?? 0;
        calls[i] ||= { id: '', type: 'function', function: { name: '', arguments: '' } };
        if (tc.id) calls[i].id = tc.id;
        if (tc.function?.name) calls[i].function.name += tc.function.name;
        if (tc.function?.arguments) calls[i].function.arguments += tc.function.arguments;
      }
      if (choice.finish_reason) finishReason = choice.finish_reason;
    }

    const toolCalls = calls.filter(Boolean).map((c, i) => ({ ...c, id: c.id || `call_${i}` }));
    yield { type: 'done', finishReason, toolCalls, message: this.assistantMessage({ content, reasoning, toolCalls }) };
  }
}

// DeepSeek: https://api-docs.deepseek.com  (OpenAI 호환)
class DeepSeekProvider extends ChatProvider {
  constructor({ apiKey, model = 'deepseek-chat', baseUrl = 'https://api.deepseek.com', ...rest }) {
    super({ name: 'DeepSeek', baseUrl, apiKey, model, ...rest });
  }

  // 추론 모드(deepseek-reasoner 등)는 도구 호출 중에 reasoning_content 를 다시 넣어 줘야 한다
  assistantMessage({ content, reasoning, toolCalls }) {
    const msg = super.assistantMessage({ content, toolCalls });
    if (reasoning && toolCalls.length) msg.reasoning_content = reasoning;
    return msg;
  }
}

// OpenAI: https://platform.openai.com/docs/api-reference/chat
class OpenAIProvider extends ChatProvider {
  constructor({ apiKey, model = 'gpt-5-mini', baseUrl = 'https://api.openai.com/v1', reasoningEffort = '', ...rest }) {
    super({ name: 'OpenAI', baseUrl, apiKey, model, ...rest });
    this.reasoningEffort = reasoningEffort; // 비어 있으면 모델 기본값
  }

  // 최신 모델은 max_tokens 대신 max_completion_tokens 를 쓰고, 추론 모델은 temperature 를 받지 않는다
  buildBody(args) {
    const body = super.buildBody(args);
    delete body.max_tokens;
    delete body.temperature;
    // 추론 모델은 생각하는 데도 토큰을 쓰므로 여유를 둔다
    body.max_completion_tokens = this.maxTokens * 4;
    if (this.reasoningEffort) body.reasoning_effort = this.reasoningEffort;
    return body;
  }

  // 일부 최신 모델은 Chat Completions 에서 도구와 추론을 함께 쓰지 못한다.
  // 그 오류를 받으면 추론을 끄고(reasoning_effort=none) 다시 보내고, 이후 요청에도 유지한다.
  retryBody({ body, status, message }) {
    if (status !== 400 || !/reasoning_effort/.test(message) || body.reasoning_effort === 'none') return null;
    this.reasoningEffort = 'none';
    return { ...body, reasoning_effort: 'none' };
  }
}

const PROVIDERS = { deepseek: DeepSeekProvider, openai: OpenAIProvider };

// .env 설정으로 공급자 생성. 키가 없으면 null (채팅 기능 꺼짐)
function createProvider(env = process.env) {
  const name = (env.CHAT_PROVIDER || (env.DEEPSEEK_API_KEY ? 'deepseek' : env.OPENAI_API_KEY ? 'openai' : '')).toLowerCase();
  if (!name) return null;
  const Cls = PROVIDERS[name];
  if (!Cls) throw new Error(`CHAT_PROVIDER=${name} 은 지원하지 않습니다. (deepseek | openai)`);
  const apiKey = name === 'deepseek' ? env.DEEPSEEK_API_KEY : env.OPENAI_API_KEY;
  if (!apiKey) throw new Error(`CHAT_PROVIDER=${name} 인데 ${name === 'deepseek' ? 'DEEPSEEK_API_KEY' : 'OPENAI_API_KEY'} 가 없습니다.`);
  return new Cls({
    apiKey,
    ...(env.CHAT_MODEL ? { model: env.CHAT_MODEL } : {}),
    ...(env.CHAT_BASE_URL ? { baseUrl: env.CHAT_BASE_URL } : {}),
    ...(name === 'openai' && env.CHAT_REASONING_EFFORT ? { reasoningEffort: env.CHAT_REASONING_EFFORT.trim().toLowerCase() } : {}),
  });
}

// ReadableStream(SSE) → 'data:' 값들
async function* sseData(body) {
  const decoder = new TextDecoder();
  let buf = '';
  for await (const chunk of body) {
    buf += decoder.decode(chunk, { stream: true });
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, '');
      buf = buf.slice(i + 1);
      if (line.startsWith('data:')) yield line.slice(5).trim();
    }
  }
  if (buf.startsWith('data:')) yield buf.slice(5).trim();
}

module.exports = { ChatProvider, DeepSeekProvider, OpenAIProvider, createProvider };
