const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'apikey, content-type, x-naoya-model-access',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const send = (payload: unknown, status = 200) =>
  Response.json(payload, { status, headers: { ...cors, 'Cache-Control': 'no-store' } });
const defaultChatModels = ['deepseek-chat-v3-0324', 'deepseek-r1-0528', 'deepseek-v4-flash-vision-exp'];

async function digest(value: string) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)));
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
  if (req.method !== 'POST') return send({ error: 'method not allowed' }, 405);

  const access = Deno.env.get('NAOYA_MODEL_ACCESS') || '';
  const providerKey = Deno.env.get('AITUNNEL_API_KEY') || '';
  if (access.length < 24 || !providerKey) return send({ error: 'Сервер моделей ещё не настроен' }, 503);
  const [expected, supplied] = await Promise.all([digest(access), digest(req.headers.get('x-naoya-model-access') || '')]);
  if (expected.reduce((diff, byte, i) => diff | (byte ^ supplied[i]), 0)) return send({ error: 'invalid access code' }, 401);

  const maxBytes = 2_500_000;
  if (Number(req.headers.get('content-length')) > maxBytes) return send({ error: 'Запрос слишком большой' }, 413);
  let input;
  try {
    const raw = await req.text();
    if (new TextEncoder().encode(raw).length > maxBytes) return send({ error: 'Запрос слишком большой' }, 413);
    input = JSON.parse(raw);
  } catch {
    return send({ error: 'invalid JSON' }, 400);
  }
  const { path, body } = input || {};
  const images = path === 'images';
  if (!images && path !== 'chat/completions') return send({ error: 'unsupported operation' }, 400);
  const override = Deno.env.get(images ? 'NAOYA_IMAGE_MODELS' : 'NAOYA_CHAT_MODELS');
  const models = override ? override.split(',').map(s => s.trim()).filter(Boolean) : images ? [] : defaultChatModels;
  if (!models.includes(body?.model)) return send({ error: 'Модель не разрешена на сервере' }, 400);
  if (images ? typeof body.prompt !== 'string' || !body.prompt.trim() || body.prompt.length > 10000
    : !Array.isArray(body.messages) || !body.messages.length || body.messages.length > 24) {
    return send({ error: 'invalid request' }, 400);
  }
  const payload = images
    ? { model: body.model, prompt: body.prompt, n: 1 }
    : { model: body.model, messages: body.messages, max_tokens: Math.max(100, Math.min(4096, Number(body.max_tokens) || 1800)),
        ...(body.tools?.some((tool: { type?: string }) => tool.type === 'aitunnel:web_search') ? { tools: [{ type: 'aitunnel:web_search', parameters: { max_results: 4 } }] } : {}) };
  try {
    const suffix = images ? 'images/generations' : 'chat/completions';
    const result = await fetch('https://api.aitunnel.ru/v1/' + suffix, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + providerKey, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(65_000),
    });
    const data = await result.json().catch(() => null);
    if (!data) return send({ error: 'Провайдер вернул некорректный ответ' }, 502);
    return send(data, result.status);
  } catch (error) {
    const timedOut = error instanceof Error && error.name === 'TimeoutError';
    return send({ error: timedOut ? 'Провайдер не ответил вовремя' : 'Не удалось связаться с провайдером' }, timedOut ? 504 : 502);
  }
});
