// Envía los avisos desde el Gmail de cada usuario.
// Secrets necesarios: GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, CRON_TOKEN
import { createClient } from 'npm:@supabase/supabase-js@2';

const APP_URL = 'https://jorgerj99.github.io/GestorDeTareas/';
const SCOPE = 'https://www.googleapis.com/auth/gmail.send';
const CAL = 'https://www.googleapis.com/auth/calendar.events';
const env = (k) => Deno.env.get(k);
const db = createClient(env('SUPABASE_URL'), JSON.parse(env('SUPABASE_SECRET_KEYS')).default);
const CORS = {
  'Access-Control-Allow-Origin': new URL(APP_URL).origin,
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });

async function google(params) {
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    body: new URLSearchParams({
      client_id: env('GOOGLE_CLIENT_ID'), client_secret: env('GOOGLE_CLIENT_SECRET'), ...params,
    }),
  });
  return await r.json();
}

const b64 = (s) => btoa(String.fromCharCode(...new TextEncoder().encode(s)));

async function sendMail(token, to, subject, text) {
  const mime = [
    'To: ' + to,
    'Subject: =?UTF-8?B?' + b64(subject.slice(0, 150)) + '?=',
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    b64(text),
  ].join('\r\n');
  const r = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ raw: b64(mime).replace(/\+/g, '-').replace(/\//g, '_') }),
  });
  if (!r.ok) console.error('Gmail', r.status, await r.text());
  return r.ok;
}

const nextDay = (d) => new Date(Date.parse(d + 'T00:00:00Z') + 864e5).toISOString().slice(0, 10);

// El id del evento sale del usuario y del elemento, así no hace falta guardarlo
async function eventId(userId, key) {
  const h = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(userId + '|' + key));
  return [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 40);
}

// Google responde 403 por varios motivos: hay que mirar cuál es
async function reason(r) {
  const text = await r.text();
  console.error('Calendar', r.status, text);
  if (r.status === 429 || /rateLimitExceeded|userRateLimitExceeded|RATE_LIMIT/i.test(text)) return 'limit';
  if (/accessNotConfigured|SERVICE_DISABLED|has not been used/i.test(text)) return 'disabled';
  if (/insufficientPermissions|insufficient authentication scopes|SCOPE_INSUFFICIENT/i.test(text)) return 'scope';
  return 'error ' + r.status;
}

async function calendar(token, userId, item) {
  const base = 'https://www.googleapis.com/calendar/v3/calendars/primary/events';
  const id = await eventId(userId, item.key);
  const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
  if (item.remove) {
    const r = await fetch(base + '/' + id, { method: 'DELETE', headers });
    return r.ok || r.status === 404 || r.status === 410 ? 'ok' : await reason(r);
  }
  const event = {
    id, status: 'confirmed', summary: String(item.title).slice(0, 200), description: String(item.detail || '').slice(0, 2000),
    start: { date: item.from }, end: { date: nextDay(item.to) },
  };
  let r = await fetch(base + '/' + id, { method: 'PUT', headers, body: JSON.stringify(event) });
  if (r.status === 404) r = await fetch(base, { method: 'POST', headers, body: JSON.stringify(event) });
  return r.ok ? 'ok' : await reason(r);
}

async function sendPending() {
  const { data: accounts, error } = await db.from('gmail_tokens').select('*');
  if (error) throw error;
  let sent = 0;
  for (const acc of accounts) {
    const due = [];
    for (const table of ['tasks', 'trips']) {
      let q = db.from(table).select('*').eq('user_id', acc.user_id).eq('remind_enabled', true)
        .eq('remind_sent', false).lte('remind_at', new Date().toISOString()).limit(20);
      if (table === 'tasks') q = q.lt('pct', 100);
      const { data, error } = await q;
      if (error) throw error;
      for (const row of data) due.push({ table, row });
    }
    if (!due.length) continue;
    const t = await google({ grant_type: 'refresh_token', refresh_token: acc.refresh_token });
    if (!t.access_token) {
      // Permiso retirado o caducado: el usuario tendrá que volver a conectar
      if (t.error === 'invalid_grant') await db.from('gmail_tokens').delete().eq('user_id', acc.user_id);
      console.error('Token', t.error);
      continue;
    }
    for (const { table, row } of due) {
      const to = (row.remind_email || '').trim();
      if (!/^[^@\s,;<>]+@[^@\s,;<>]+$/.test(to)) continue;
      const title = table === 'tasks' ? row.name : 'Salida: ' + row.dest;
      const detail = (table === 'tasks' ? row.obs : row.notes) || '';
      if (await sendMail(t.access_token, to, 'Recordatorio: ' + title, title + '\n\n' + detail)) {
        await db.from(table).update({ remind_sent: true }).eq('user_id', acc.user_id).eq('id', row.id);
        sent++;
      }
    }
  }
  return sent;
}

export async function handler(req) {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  try {
    const body = await req.json();

    if (body.action === 'send') {
      if (!env('CRON_TOKEN') || req.headers.get('x-cron-token') !== env('CRON_TOKEN')) return json({ error: 'No autorizado' }, 401);
      return json({ sent: await sendPending() });
    }

    const jwt = (req.headers.get('Authorization') || '').replace('Bearer ', '');
    const { data: auth } = await db.auth.getUser(jwt);
    const user = auth && auth.user;
    if (!user) return json({ error: 'Inicia sesión' }, 401);

    if (body.action === 'status') {
      const { data } = await db.from('gmail_tokens').select('email').eq('user_id', user.id).maybeSingle();
      return json({ email: data ? data.email : null });
    }
    if (body.action === 'disconnect') {
      await db.from('gmail_tokens').delete().eq('user_id', user.id);
      return json({ email: null });
    }
    if (body.action === 'connect') {
      const { data, error } = await db.from('gmail_estados').insert({ user_id: user.id }).select().single();
      if (error) throw error;
      return json({
        url: 'https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({
          client_id: env('GOOGLE_CLIENT_ID'), redirect_uri: APP_URL, response_type: 'code',
          scope: 'openid email ' + SCOPE + ' ' + CAL, access_type: 'offline', prompt: 'consent', state: data.estado,
        }),
      });
    }
    if (body.action === 'finish') {
      // El estado debe pertenecer a quien tiene la sesión abierta
      const { data: st } = await db.from('gmail_estados').delete().eq('estado', body.state).eq('user_id', user.id)
        .gte('creado', new Date(Date.now() - 600000).toISOString()).select().maybeSingle();
      if (!st) return json({ error: 'Solicitud caducada, vuelve a intentarlo' }, 400);
      const t = await google({ grant_type: 'authorization_code', code: body.code, redirect_uri: APP_URL });
      if (!t.refresh_token || !(t.scope || '').includes(SCOPE)) return json({ error: 'Falta el permiso para enviar correos' }, 400);
      const claims = JSON.parse(atob(t.id_token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
      const { error } = await db.from('gmail_tokens').upsert({ user_id: user.id, email: claims.email, refresh_token: t.refresh_token });
      if (error) throw error;
      return json({ email: claims.email });
    }
    if (body.action === 'calendar') {
      const { data: acc } = await db.from('gmail_tokens').select('refresh_token').eq('user_id', user.id).maybeSingle();
      if (!acc) return json({ error: 'Conecta tu cuenta de Google' }, 400);
      const t = await google({ grant_type: 'refresh_token', refresh_token: acc.refresh_token });
      if (!t.access_token) return json({ error: 'Vuelve a conectar tu cuenta de Google' }, 400);
      const done = [];
      let error = null;
      for (const item of (body.items || []).slice(0, 20)) {
        let status = await calendar(t.access_token, user.id, item);
        for (let i = 1; status === 'limit' && i <= 3; i++) {
          await new Promise((ok) => setTimeout(ok, i * 1000));
          status = await calendar(t.access_token, user.id, item);
        }
        if (status === 'ok') { done.push(item.key); continue; }
        error = status;
        if (['limit', 'scope', 'disabled'].includes(status)) break;
      }
      // Se devuelve lo conseguido aunque haya fallado algo
      return json({ done, error });
    }
    return json({ error: 'Acción desconocida' }, 400);
  } catch (e) {
    console.error(e);
    return json({ error: 'Error interno' }, 500);
  }
}

Deno.serve(handler);
