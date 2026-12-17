/*
 * Проксі для «Посилок» (Cloudflare Workers, безплатний план).
 * Потрібен лише якщо Нова Пошта або Checkbox блокують запити з браузера (CORS).
 * Пропускає запити ТІЛЬКИ до API Нової Пошти й Checkbox і ТІЛЬКИ з твого сайту.
 */
const ALLOWED_ORIGINS = [
  'https://ТВІЙ-ЛОГІН.github.io',   // ← зміни на адресу свого GitHub Pages
];
const ALLOWED_HOSTS = ['api.novaposhta.ua', 'api.checkbox.ua', 'dev-api.checkbox.ua'];

export default {
  async fetch(req) {
    const origin = req.headers.get('Origin') || '';
    const cors = {
      'Access-Control-Allow-Origin': ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0],
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-License-Key, X-Client-Name, X-Client-Version',
      'Access-Control-Max-Age': '86400',
      'Vary': 'Origin',
    };
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (!ALLOWED_ORIGINS.includes(origin)) return new Response('forbidden origin', { status: 403, headers: cors });

    let target;
    try { target = new URL(new URL(req.url).searchParams.get('u')); } catch { return new Response('bad url', { status: 400, headers: cors }); }
    if (target.protocol !== 'https:' || !ALLOWED_HOSTS.includes(target.hostname)) return new Response('host not allowed', { status: 403, headers: cors });

    const h = new Headers();
    for (const k of ['content-type', 'authorization', 'x-license-key', 'x-client-name', 'x-client-version']) {
      const v = req.headers.get(k); if (v) h.set(k, v);
    }
    const res = await fetch(target.toString(), {
      method: req.method, headers: h,
      body: ['GET', 'HEAD'].includes(req.method) ? undefined : await req.arrayBuffer(),
    });
    const out = new Headers(cors);
    out.set('Content-Type', res.headers.get('Content-Type') || 'application/json');
    return new Response(res.body, { status: res.status, headers: out });
  },
};
