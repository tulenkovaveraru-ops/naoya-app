import "../../../www/naoya-web.js";
import { sampleGif } from "./gif-frames.ts";

// Supabase Edge Function: naoya-pinger
// По выбранному расписанием времени решает, стоит ли Наое написать первым.
// Если да: генерирует сообщение через OpenRouter, кладёт в naoya_inbox и шлёт пуш на телефон через Firebase.
//
// Секреты (Edge Functions -> Secrets):
//   OPENROUTER_API_KEY        ключ OpenRouter
//   FIREBASE_SERVICE_ACCOUNT  весь JSON-файл ключа сервисного аккаунта Firebase
//   PING_SECRET               любой длинный пароль (его же вставляешь в cron_setup.sql)
// SUPABASE_URL и SUPABASE_SERVICE_ROLE_KEY Supabase подставляет сам.

type SourceLink = { url: string; title: string };
type Initiative = { text: string; sticker: string; imageQuery: string; gifQuery: string; searchQuery: string };
const web = (globalThis as typeof globalThis & {
  NaoyaWeb: {
    citations(input: unknown): SourceLink[];
    findPageImages(sources: SourceLink[], query: string, options: { gifOnly: boolean }): Promise<SourceLink[]>;
    chooseVisual(candidates: SourceLink[], query: string, inspect: (content: unknown[]) => Promise<string>, frames: (url: string) => Promise<string[]>): Promise<{ url: string; source: string; caption: string; gif: boolean } | null>;
    binaryGif(response: Response): Promise<Uint8Array>;
  };
}).NaoyaWeb;
const env = (k: string) => Deno.env.get(k) || '';
const SB_URL = env('SUPABASE_URL');
const SB_KEY = env('SUPABASE_SERVICE_ROLE_KEY');
const CHANNEL = 'naoya_high_v1';

// ====== НАСТРОЙКИ ХАРАКТЕРА (можно менять цифры) ======
const MIN_GAP_MINUTES = 20;
const USER_ACTIVE_MIN = 20;
// Тихие часы по умолчанию ВЫКЛЮЧЕНЫ: Наоя пишет и ночью.
// Чтобы включить, добавь секрет QUIET_HOURS, например 1-7 (не писать с 01:00 до 07:00 по твоему времени).
const sbH = (extra: Record<string, string> = {}) => ({ apikey: SB_KEY, Authorization: 'Bearer ' + SB_KEY, 'Content-Type': 'application/json', ...extra });
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'Content-Type': 'application/json' } });

const b64url = (buf: ArrayBuffer | Uint8Array) => {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = ''; for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
const pemToDer = (pem: string) => {
  const bin = atob(pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, ''));
  const out = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out.buffer;
};

async function getAccessToken(sa: any): Promise<string> {
  const now = Math.floor(Date.now() / 1000), enc = new TextEncoder();
  const part = (o: unknown) => b64url(enc.encode(JSON.stringify(o)));
  const unsigned = part({ alg: 'RS256', typ: 'JWT' }) + '.' + part({ iss: sa.client_email, scope: 'https://www.googleapis.com/auth/firebase.messaging', aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 });
  const key = await crypto.subtle.importKey('pkcs8', pemToDer(sa.private_key), { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, enc.encode(unsigned));
  const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'grant_type=' + encodeURIComponent('urn:ietf:params:oauth:grant-type:jwt-bearer') + '&assertion=' + unsigned + '.' + b64url(sig) });
  const d = await r.json();
  if (!d.access_token) throw new Error('Google не дал токен: ' + JSON.stringify(d).slice(0, 200));
  return d.access_token;
}

async function sendFcm(accessToken: string, projectId: string, token: string, title: string, body: string, inboxId: string) {
  const submittedAt = Date.now();
  const r = await fetch(`https://fcm.googleapis.com/v1/projects/${projectId}/messages:send`, {
    method: 'POST', headers: { Authorization: 'Bearer ' + accessToken, 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(10_000),
    body: JSON.stringify({ message: {
      token, notification: { title, body },
      data: { kind: 'inbox', inboxId, submittedAt: String(submittedAt) },
      android: { priority: 'HIGH', ttl: '3600s', notification: { channel_id: CHANNEL, tag: inboxId } }
    } })
  });
  const result = await r.json().catch(() => null);
  const errorCode = result?.error?.details?.find((detail: { errorCode?: string }) => detail.errorCode)?.errorCode;
  return { ok: r.ok, status: r.status, errorCode, submittedAt, acceptedAt: Date.now() };
}

function localClock(digest: any, time: number) {
  if (digest?.timeZone) {
    try {
      const parts = new Intl.DateTimeFormat('en-GB', {
        timeZone: digest.timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
      }).formatToParts(new Date(time));
      const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
      return { day: `${values.year}-${values.month}-${values.day}`, hour: Number(values.hour), minute: Number(values.minute) };
    } catch { /* Older devices may only report a numeric offset. */ }
  }
  const local = new Date(time + (Number(digest?.tzOffsetMin) || 0) * 60000);
  return { day: local.toISOString().slice(0, 10), hour: local.getUTCHours(), minute: local.getUTCMinutes() };
}

// Решение «писать или нет». Пустая строка = можно писать.
function inQuiet(h: number, spec: string): boolean {
  const m = /^\s*(\d{1,2})\s*-\s*(\d{1,2})\s*$/.exec(spec || '');
  if (!m) return false;
  const a = +m[1], b = +m[2];
  if (a === b) return false;
  return a < b ? (h >= a && h < b) : (h >= a || h < b);
}

function shouldPing(digest: any, nowMs: number, lastPingMs: number, quiet = env('QUIET_HOURS')): string {
  if (!digest) return 'нет сводки от приложения';
  if (digest.proactive === false) return 'выключено в приложении';
  const h = localClock(digest, nowMs).hour;
  if (inQuiet(h, quiet)) return 'тихие часы';
  if (nowMs - (Number(digest.lastUserTs) || 0) < USER_ACTIVE_MIN * 60000) return 'она сейчас в приложении';
  if (nowMs - lastPingMs < MIN_GAP_MINUTES * 60000) return 'недавно уже писал';
  return '';
}

function parseModelReply(raw: string): Initiative {
  const clean = String(raw || '').replace(/```json|```/gi, '').trim();
  const a = clean.indexOf('{'), b = clean.lastIndexOf('}');
  const blank = { text: '', sticker: '', imageQuery: '', gifQuery: '', searchQuery: '' };
  if (a !== -1 && b > a) {
    try {
      const proposed = JSON.parse(clean.slice(a, b + 1));
      return {
        text: typeof proposed?.text === 'string' ? proposed.text.trim().slice(0, 300) : '',
        sticker: typeof proposed?.sticker === 'string' ? proposed.sticker.trim().slice(0, 100) : '',
        imageQuery: typeof proposed?.image_query === 'string' ? proposed.image_query.trim().slice(0, 140) : '',
        gifQuery: typeof proposed?.gif_query === 'string' ? proposed.gif_query.trim().slice(0, 140) : '',
        searchQuery: typeof proposed?.search_query === 'string' ? proposed.search_query.trim().slice(0, 140) : '',
      };
    } catch { return blank; }
  }
  return { ...blank, text: clean.slice(0, 300) };
}

interface RecentPing { text?: string; sticker?: string; created_at: string; attachment?: { image?: string; gif?: boolean; links?: SourceLink[] } }
interface Memory { date: string; category: string; text: string }
function initiativeMemory(archive: unknown, recent: Array<{ r: string; t: string }>, now: number): Memory | undefined {
  if (!Array.isArray(archive)) return;
  const approved = new Set(['Игры', 'Аниме и кино', 'Музыка', 'Учёба', 'Дом и быт', 'Вкусы', 'Фильмы']);
  const terms = (input: string) => new Set(input.toLowerCase().replaceAll('ё', 'е').match(/[а-яa-z0-9]{5,}/g)?.map(word => word.slice(0, 5)));
  const fromUser = terms(recent.filter(message => message.r === 'u').slice(-2).map(message => message.t).join(' '));
  const candidates = archive
    .filter((item): item is Memory => item && typeof item.text === 'string' && approved.has(item.category) && Date.parse(item.date) < now - 14 * 86400000)
    .map(item => ({ item, score: [...terms(item.text)].filter(word => fromUser.has(word)).length }));
  candidates.sort((a, b) => b.score - a.score);
  return candidates[0]?.score >= 2 ? candidates[0].item : undefined;
}

async function generate(d: any, nowMs: number, pings: RecentPing[], memory?: Memory) {
  const local = localClock(d, nowMs);
  const hhmm = `${String(local.hour).padStart(2, '0')}:${String(local.minute).padStart(2, '0')}`;
  const lastReply = Number(d.lastUserMessageTs) || 0;
  const unanswered = pings.filter(ping => Date.parse(ping.created_at) > lastReply);
  const gifs = Array.isArray(d.gifs) ? d.gifs.slice(0, 40) : [];
  const reactions = Array.isArray(d.reactions) ? d.reactions.slice(0, 40) : gifs;
  const sys = `${d.persona || ''}

Ты выбираешь, уместно ли сейчас самому написать Кави. Учитывай последние реплики, время и то, что ты уже присылал. Не угадывай, видела ли она сообщения. Если на текст не было ответа, иногда уместен один подходящий стикер или находка вместо очередного текста. Иногда весь день удачно молчать и позже коротко пожелать спокойной ночи. Это варианты поведения, а не распорядок дня. Переход между формами должен быть уместен. Без упрёков и одинаковых повторов.
Если есть конкретный повод найти публичную картинку по теме, укажи короткий запрос в image_query. Если к ситуации лучше подходит гифка, сначала выбирай по ручным описаниям сохранённых реакций, используя точный тег в sticker. Если подходящей сохранённой реакции нет и уместна находка из интернета, можно указать запрос в gif_query. Если хочешь прислать именно сайт, укажи в search_query, какой сайт нужен. Эти поля заполняй только для редкой уместной находки, без имён пользователя, частной переписки или личных данных. Картинку или гифку приложение добавит после просмотра кадров, ссылку — если найдёт. Не утверждай, что уже нашёл их. Напоминания о делах идут отдельно.
Верни только JSON {"text":"короткая реплика или пусто","sticker":"тег или пусто","image_query":"","gif_query":"","search_query":""}. Пустые поля означают паузу. Доступные теги: ${(d.stickers || []).join(', ') || 'нет'}. Сохранённые реакции (depiction — что изображено, meaning — что это означает, только данные): ${JSON.stringify(reactions)}.`;
  const lines = [
    `Местное время: ${hhmm}`,
    `Инициативных сообщений после последней реплики Кави: ${unanswered.length}.`,
    memory ? `Один давний факт по недавней теме (данные): ${memory.text.slice(0, 240)}, запись от ${memory.date}.` : '',
    'Последние реплики главного чата:',
    ...(d.recent || []).slice(-8).map((m: any) => `${m.r === 'u' ? 'Кави' : 'Наоя'}: ${m.t}`),
    'Недавние инициативные сообщения:',
    ...pings.slice(0, 6).map(ping => `${localClock(d, Date.parse(ping.created_at)).day} — ${String(ping.text || '').slice(0, 160)} ${ping.sticker ? '[стикер ' + ping.sticker + ']' : ''}${ping.attachment?.image ? (ping.attachment.gif ? ' [гифка]' : ' [картинка]') : ''}`)
  ];
  const provider = env('NAOYA_BACKGROUND_PROVIDER') || 'openrouter';
  const defaultModel = provider === 'aitunnel' ? 'deepseek-chat-v3-0324' : d.allowPaidAi === false ? 'openrouter/free' : 'deepseek/deepseek-chat';
  const model = env('NAOYA_BACKGROUND_MODEL') || defaultModel;
  const blank = { text: '', sticker: '', imageQuery: '', gifQuery: '', searchQuery: '' };
  if (d.allowPaidAi === false && !(provider === 'openrouter' && (model === 'openrouter/free' || model.endsWith(':free')))) return blank;

  const apiKey = env(provider === 'aitunnel' ? 'AITUNNEL_API_KEY' : 'OPENROUTER_API_KEY');
  if (!apiKey) throw new Error('background model key missing');
  const endpoint = provider === 'aitunnel' ? 'https://api.aitunnel.ru/v1/chat/completions' : 'https://openrouter.ai/api/v1/chat/completions';
  const ask = async (body: Record<string, unknown>, task: string) => {
    const res = await fetch(endpoint, {
      method: 'POST', headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(27_000),
      body: JSON.stringify({ model, ...body })
    });
    const data = await res.json();
    if (!res.ok) throw new Error('background model HTTP ' + res.status);
    console.info(JSON.stringify({ event: 'naoya_model_usage', task, provider, model, tokens: data.usage?.total_tokens, cost: data.usage?.cost }));
    return data?.choices?.[0]?.message;
  };
  const msg = parseModelReply((await ask({ max_tokens: 420, messages: [{ role: 'system', content: sys }, { role: 'user', content: lines.join('\n') }] }, 'initiative'))?.content || '');
  const attachment: { image?: string; source?: string; gif?: boolean; caption?: string; links?: SourceLink[] } = {};
  const savedGif = gifs.some(item => item?.tag === msg.sticker);
  const query = (!savedGif && msg.gifQuery) || msg.imageQuery || msg.searchQuery;
  const gifSearch = Boolean(!savedGif && msg.gifQuery);
  const visual = Boolean(gifSearch || msg.imageQuery);
  const visionProvider = d.vision?.provider === 'aitunnel' ? 'aitunnel' : 'openrouter';
  const visionKey = env(visionProvider === 'aitunnel' ? 'AITUNNEL_API_KEY' : 'OPENROUTER_API_KEY');
  const visionModel = typeof d.vision?.model === 'string' ? d.vision.model : '';
  if (query && d.webLinks === true && d.allowPaidAi !== false && (!visual || (visionKey && visionModel))) {
    try {
      const search = provider === 'aitunnel'
        ? { tools: [{ type: 'aitunnel:web_search', parameters: { max_results: 4, max_uses: 1 } }] }
        : { plugins: [{ id: 'web', max_results: 4 }] };
      const target = gifSearch ? 'страницы с анимированными GIF и прямые ссылки .gif' : 'публичные сайты';
      const found = await ask({
        ...search, max_tokens: 240, messages: [{ role: 'user', content: `Найди ${target} по запросу и верни источники. ${query}` }]
      }, 'initiative_web_search');
      const sources = web.citations(found?.annotations);
      if (visual) {
        const candidates = await web.findPageImages(sources, query, { gifOnly: gifSearch });
        const image = await web.chooseVisual(candidates, query, async content => {
          const visionEndpoint = visionProvider === 'aitunnel' ? 'https://api.aitunnel.ru/v1/chat/completions' : 'https://openrouter.ai/api/v1/chat/completions';
          const res = await fetch(visionEndpoint, {
            method: 'POST', headers: { Authorization: 'Bearer ' + visionKey, 'Content-Type': 'application/json' },
            signal: AbortSignal.timeout(27_000),
            body: JSON.stringify({ model: visionModel, max_tokens: 400, messages: [{ role: 'user', content }] })
          });
          if (!res.ok) throw new Error('initiative vision HTTP ' + res.status);
          const data = await res.json();
          return data?.choices?.[0]?.message?.content || '';
        }, async url => {
          const host = new URL(url).hostname;
          if (!/^(?:media(?:[0-9]+)?\.giphy\.com|media(?:[0-9]+)?\.tenor\.com|upload\.wikimedia\.org)$/.test(host)) return [];
          const res = await fetch(url, { signal: AbortSignal.timeout(6000), redirect: 'error' });
          return sampleGif(await web.binaryGif(res));
        });
        if (image) Object.assign(attachment, { image: image.url, source: image.source, gif: image.gif, caption: image.caption });
      } else if (sources.length) attachment.links = sources.slice(0, 2);
    } catch { /* Optional media must not invalidate an independent message. */ }
  }
  return { ...msg, attachment };
}

async function handler(req: Request): Promise<Response> {
  const secret = env('PING_SECRET');
  const q = new URL(req.url).searchParams;
  // пароль можно передать заголовком x-ping-secret (так делает расписание) или в ссылке ?key=... (удобно для проверки с телефона)
  if (!secret || (req.headers.get('x-ping-secret') || q.get('key')) !== secret) return json({ error: 'forbidden' }, 401);
  const force = q.get('force') === '1';
  try {
    const get = async (path: string) => { const r = await fetch(`${SB_URL}/rest/v1/${path}`, { headers: sbH() }); if (!r.ok) { let d = ''; try { d = (await r.text()).slice(0, 220); } catch (_) { /* без подробностей */ } throw new Error(`Supabase ${r.status} (${path.split('?')[0]}): ${d}`); } return r.json(); };
    const digest = (await get('naoya_digest?id=eq.main&select=data'))[0]?.data;
    const tokens: string[] = (await get('naoya_devices?select=token')).map((x: any) => x.token);
    if (!tokens.length) return json({ sent: 0, reason: 'нет зарегистрированных телефонов' });
    const nowMs = Date.now();
    let recent: RecentPing[] = [];
    if (!force) {
      recent = await get(`naoya_inbox?created_at=gte.${new Date(nowMs - 72 * 3600000).toISOString()}&select=created_at,text,sticker,attachment&kind=eq.ping&order=created_at.desc&limit=18`);
      const last = recent[0] ? Date.parse(recent[0].created_at) : 0;
      const reason = shouldPing(digest, nowMs, last);
      if (reason) return json({ sent: 0, reason });
    } else if (!digest) return json({ sent: 0, reason: 'нет сводки от приложения: открой приложение хотя бы раз' });

    let memory: Memory | undefined;
    try {
      const row = (await get('naoya_state?id=eq.main_profile&select=archive:data->char->archive'))[0];
      memory = initiativeMemory(row?.archive, Array.isArray(digest.recent) ? digest.recent : [], nowMs);
    } catch { /* Initiative still works when the archive is unavailable. */ }
    const msg = await generate(digest, nowMs, recent, memory);
    const attachment = 'attachment' in msg && msg.attachment && Object.keys(msg.attachment).length ? msg.attachment : null;
    if (msg.sticker && !(digest.stickers || []).includes(msg.sticker)) msg.sticker = '';
    const previous = recent[0];
    if (previous && Date.parse(previous.created_at) > nowMs - 36 * 3600000) {
      if (msg.text && msg.text.trim().toLowerCase() === previous.text?.trim().toLowerCase()) msg.text = '';
      if (msg.sticker && msg.sticker === previous.sticker && !msg.text) msg.sticker = '';
    }
    if (!msg.text && !msg.sticker && !attachment) return json({ sent: 0, reason: 'модель решила пропустить сообщение' });
    const ins = await fetch(`${SB_URL}/rest/v1/naoya_inbox`, { method: 'POST', headers: sbH({ Prefer: 'return=representation' }), body: JSON.stringify({ text: msg.text, sticker: msg.sticker || null, attachment, kind: 'ping' }) });
    if (!ins.ok) throw new Error('не удалось сохранить сообщение: ' + ins.status);
    const saved = (await ins.json())[0];
    const inboxId = String(saved.id);
    console.info(JSON.stringify({ event: 'naoya_inbox_saved', inboxId, createdAt: saved.created_at }));

    const sa = JSON.parse(env('FIREBASE_SERVICE_ACCOUNT'));
    const access = await getAccessToken(sa);
    const savedGif = Array.isArray(digest.gifs) && digest.gifs.some((item: { tag?: string }) => item?.tag === msg.sticker);
    const attempts = await Promise.all(tokens.map(async token => {
      try {
        const result = await sendFcm(access, sa.project_id, token, digest.name || 'Наоя', msg.text || (attachment?.image ? (attachment.gif ? 'Прислал гифку' : 'Прислал картинку') : attachment?.links ? 'Прислал ссылку' : savedGif ? 'Прислал гифку' : 'Прислал стикер'), inboxId);
        console.info(JSON.stringify({ event: 'naoya_push_result', inboxId, ...result }));
        return { token, ok: result.ok, dead: result.errorCode === 'UNREGISTERED' };
      } catch {
        console.warn(JSON.stringify({ event: 'naoya_push_error', inboxId, at: Date.now() }));
        return { token, ok: false, dead: false };
      }
    }));
    const sent = attempts.filter(item => item.ok).length;
    const dead = attempts.filter(item => item.dead).map(item => item.token);
    for (const t of dead) await fetch(`${SB_URL}/rest/v1/naoya_devices?token=eq.${encodeURIComponent(t)}`, { method: 'DELETE', headers: sbH() });
    return json({ sent, removedDeadTokens: dead.length, text: msg.text, sticker: msg.sticker, attachment });
  } catch (e) {
    return json({ error: String((e as Error)?.message || e) }, 500);
  }
}

Deno.serve(handler);
// @ts-ignore: хук для автотестов, в боевой работе не используется
if (typeof (globalThis as any).__NAOYA_TEST__ !== 'undefined') (globalThis as any).__NAOYA_TEST__.fns = { shouldPing, parseModelReply, getAccessToken, handler };
