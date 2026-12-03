// Supabase Edge Function: naoya-pinger
// Раз в 20 минут (по расписанию) решает, стоит ли Наое написать первым.
// Если да: генерирует сообщение через OpenRouter, кладёт в naoya_inbox и шлёт пуш на телефон через Firebase.
//
// Секреты (Edge Functions -> Secrets):
//   OPENROUTER_API_KEY        ключ OpenRouter
//   FIREBASE_SERVICE_ACCOUNT  весь JSON-файл ключа сервисного аккаунта Firebase
//   PING_SECRET               любой длинный пароль (его же вставляешь в cron_setup.sql)
// SUPABASE_URL и SUPABASE_SERVICE_ROLE_KEY Supabase подставляет сам.

const env = (k: string) => Deno.env.get(k) || '';
const SB_URL = env('SUPABASE_URL');
const SB_KEY = env('SUPABASE_SERVICE_ROLE_KEY');
const CHANNEL = 'naoya_high_v1';

// ====== НАСТРОЙКИ ХАРАКТЕРА (можно менять цифры) ======
const MIN_GAP_H = 3;        // не чаще, чем раз в N часов
const MAX_PER_DAY = 4;      // не больше N сообщений за сутки
const CHANCE = 0.35;        // шанс написать при каждой проверке (проверка раз в 20 минут)
const USER_ACTIVE_MIN = 45; // не писать, если она была в приложении меньше N минут назад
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
  const r = await fetch(`https://fcm.googleapis.com/v1/projects/${projectId}/messages:send`, {
    method: 'POST', headers: { Authorization: 'Bearer ' + accessToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: { token, notification: { title, body }, data: { kind: 'inbox', inboxId }, android: { priority: 'HIGH', notification: { channel_id: CHANNEL } } } })
  });
  return { ok: r.ok, status: r.status, text: r.ok ? '' : await r.text() };
}

// Решение «писать или нет». Пустая строка = можно писать.
function inQuiet(h: number, spec: string): boolean {
  const m = /^\s*(\d{1,2})\s*-\s*(\d{1,2})\s*$/.exec(spec || '');
  if (!m) return false;
  const a = +m[1], b = +m[2];
  if (a === b) return false;
  return a < b ? (h >= a && h < b) : (h >= a || h < b);
}

function shouldPing(digest: any, nowMs: number, lastPingMs: number, pingsToday: number, rnd = Math.random(), quiet = env('QUIET_HOURS')): string {
  if (!digest) return 'нет сводки от приложения';
  if (digest.proactive === false) return 'выключено в приложении';
  const h = new Date(nowMs + (Number(digest.tzOffsetMin) || 0) * 60000).getUTCHours();
  if (inQuiet(h, quiet)) return 'тихие часы';
  if (nowMs - (Number(digest.lastUserTs) || 0) < USER_ACTIVE_MIN * 60000) return 'она сейчас в приложении';
  if (nowMs - lastPingMs < MIN_GAP_H * 3600000) return 'недавно уже писал';
  if (pingsToday >= MAX_PER_DAY) return 'лимит на сегодня';
  if (rnd > CHANCE) return 'не в этот раз';
  return '';
}

function parseModelReply(raw: string): { text: string; sticker: string } {
  const s = String(raw || '').replace(/```json|```/gi, '').trim();
  const a = s.indexOf('{'), b = s.lastIndexOf('}');
  if (a !== -1 && b > a) {
    try { const o = JSON.parse(s.slice(a, b + 1)); if (o && typeof o.text === 'string') return { text: o.text.trim(), sticker: String(o.sticker || '').trim() }; } catch (_) { /* ниже запасной вариант */ }
  }
  return { text: s.replace(/^[\s{"]+|[\s}"]+$/g, '').slice(0, 300), sticker: '' };
}

async function generate(d: any, nowMs: number) {
  const local = new Date(nowMs + (Number(d.tzOffsetMin) || 0) * 60000);
  const hhmm = `${String(local.getUTCHours()).padStart(2, '0')}:${String(local.getUTCMinutes()).padStart(2, '0')}`;
  const sys = `${d.persona || ''}\n\nСЕЙЧАС: ты сам пишешь ПЕРВЫМ, она тебе не писала. Напиши ОДНО короткое сообщение (до 220 символов), как парень в мессенджере: по делу или живая мысль от себя, без «как дела?» и шаблонных приветствий. Без ролевых звёздочек и скобок.\nФормат ответа: ТОЛЬКО JSON {"text":"...","sticker":"тег из списка или пустая строка"}. Стикер добавляй примерно в каждом третьем сообщении и только если тег подходит. Теги: ${(d.stickers || []).join(', ') || 'нет'}.`;
  const lines = [
    `Время у неё: ${hhmm}`,
    `Планы сегодня: ${(d.plansToday || []).join('; ') || 'нет'}`,
    `Планы завтра: ${(d.plansTomorrow || []).join('; ') || 'нет'}`,
    `Деньги: остаток месяца ${d.money?.left ?? '?'} ₽, сегодня потрачено ${d.money?.spentToday ?? 0} ₽ из лимита ${d.money?.dailyLimit ?? '?'} ₽`,
    `Шаги: ${d.steps ?? 0}. Состояние Наои: ${JSON.stringify(d.stats || {})}`,
    'Последние сообщения:', ...(d.recent || []).map((m: any) => `${m.r === 'u' ? 'она' : 'ты'}: ${m.t}`)
  ];
  const r = await fetch('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST', headers: { Authorization: 'Bearer ' + env('OPENROUTER_API_KEY'), 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: d.model || 'deepseek/deepseek-chat', temperature: 0.9, max_tokens: 300, messages: [{ role: 'system', content: sys }, { role: 'user', content: lines.join('\n') }] })
  });
  const data = await r.json();
  if (!r.ok) throw new Error('OpenRouter: ' + (data?.error?.message || r.status));
  return parseModelReply(data?.choices?.[0]?.message?.content || '');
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
    if (!force) {
      const tz = (Number(digest?.tzOffsetMin) || 0) * 60000, loc = new Date(nowMs + tz);
      const dayStart = Date.UTC(loc.getUTCFullYear(), loc.getUTCMonth(), loc.getUTCDate()) - tz;
      const todays = await get(`naoya_inbox?created_at=gte.${new Date(dayStart).toISOString()}&select=created_at&order=created_at.desc`);
      const last = todays[0] ? Date.parse(todays[0].created_at) : 0;
      const lastAny = last || (await get('naoya_inbox?select=created_at&order=created_at.desc&limit=1'))[0]?.created_at;
      const reason = shouldPing(digest, nowMs, last || (lastAny ? Date.parse(lastAny) : 0), todays.length);
      if (reason) return json({ sent: 0, reason });
    } else if (!digest) return json({ sent: 0, reason: 'нет сводки от приложения: открой приложение хотя бы раз' });

    const msg = await generate(digest, nowMs);
    if (!msg.text) return json({ sent: 0, reason: 'модель вернула пустой текст' });
    const ins = await fetch(`${SB_URL}/rest/v1/naoya_inbox`, { method: 'POST', headers: sbH({ Prefer: 'return=representation' }), body: JSON.stringify({ text: msg.text, sticker: msg.sticker || null, kind: 'ping' }) });
    if (!ins.ok) throw new Error('не удалось сохранить сообщение: ' + ins.status);
    const inboxId = (await ins.json())[0].id;

    const sa = JSON.parse(env('FIREBASE_SERVICE_ACCOUNT'));
    const access = await getAccessToken(sa);
    let sent = 0; const dead: string[] = [];
    for (const t of tokens) {
      const r = await sendFcm(access, sa.project_id, t, digest.name || 'Наоя', msg.text, inboxId);
      if (r.ok) sent++; else if (r.status === 404 || /UNREGISTERED|not a valid FCM registration token/i.test(r.text)) dead.push(t);
    }
    for (const t of dead) await fetch(`${SB_URL}/rest/v1/naoya_devices?token=eq.${encodeURIComponent(t)}`, { method: 'DELETE', headers: sbH() });
    return json({ sent, removedDeadTokens: dead.length, text: msg.text, sticker: msg.sticker });
  } catch (e) {
    return json({ error: String((e as Error)?.message || e) }, 500);
  }
}

Deno.serve(handler);
// @ts-ignore: хук для автотестов, в боевой работе не используется
if (typeof (globalThis as any).__NAOYA_TEST__ !== 'undefined') (globalThis as any).__NAOYA_TEST__.fns = { shouldPing, parseModelReply, getAccessToken, handler };
