// FileStudio AI proxy for Cloudflare Workers + Workers AI.
// Why this exists: a static site cannot hold a secret. This Worker is the only place that talks to the AI provider.
// With the Workers AI *binding* (env.AI) there is no API key at all: access comes from the Worker's own Cloudflare account.
// The free allocation is shared by everyone who uses your site. When it runs out the Worker answers 429 and the app says so.
// VERIFY before deploying: model names, the daily free allocation and the data-use terms in Cloudflare's current docs.

const ALLOWED_ORIGINS = ['https://rayokie.github.io'];       // browsers only. Non-browser clients can fake Origin, so the rate limit below is the real guard.
const TEXT_MODEL = '@cf/meta/llama-3.1-8b-instruct';          // check the current model catalogue in your dashboard
const MAX_BODY = 24 * 1024, MAX_MSGS = 8, MAX_CHARS = 12000, MAX_TOKENS = 400;

const mem = new Map();                                        // fallback limiter (per isolate). Prefer the Rate Limiting binding when you have it.
function softLimit(ip) { const now = Date.now(), r = (mem.get(ip) || []).filter(t => now - t < 60000); if (r.length >= 12) return false; r.push(now); mem.set(ip, r); if (mem.size > 5000) mem.clear(); return true; }

export default {
  async fetch(req, env) {
    const origin = req.headers.get('Origin') || '';
    const cors = { 'Access-Control-Allow-Origin': ALLOWED_ORIGINS.includes(origin) ? origin : 'null', 'Access-Control-Allow-Headers': 'content-type,x-fs-task', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS', 'Vary': 'Origin' };
    const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { ...cors, 'content-type': 'application/json', 'cache-control': 'no-store' } });
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (!ALLOWED_ORIGINS.includes(origin)) return json({ error: 'forbidden' }, 403);
    const url = new URL(req.url);
    if (url.pathname === '/health') return json({ ok: true, model: TEXT_MODEL, vision: false });
    if (url.pathname !== '/v1/chat/completions' || req.method !== 'POST') return json({ error: 'not found' }, 404);

    const ip = req.headers.get('CF-Connecting-IP') || 'unknown';
    const allowed = env.LIMITER ? (await env.LIMITER.limit({ key: ip })).success : softLimit(ip);
    if (!allowed) return json({ error: 'rate limited' }, 429);

    const raw = await req.text();
    if (raw.length > MAX_BODY) return json({ error: 'too large' }, 413);
    let b; try { b = JSON.parse(raw); } catch { return json({ error: 'bad json' }, 400); }
    const msgs = Array.isArray(b.messages) ? b.messages : [];
    if (!msgs.length || msgs.length > MAX_MSGS || !msgs.every(m => m && ['system', 'user', 'assistant'].includes(m.role) && typeof m.content === 'string')) return json({ error: 'bad messages' }, 400);
    if (msgs.reduce((n, m) => n + m.content.length, 0) > MAX_CHARS) return json({ error: 'too large' }, 413);

    try {
      const out = await env.AI.run(TEXT_MODEL, { messages: msgs, max_tokens: Math.min(MAX_TOKENS, +b.max_tokens || 300), temperature: Math.min(1, +b.temperature || 0.2) });
      return json({ choices: [{ message: { role: 'assistant', content: String(out.response || '') } }] });   // nothing is logged or stored here
    } catch (e) {
      const m = String(e && e.message || '');
      return json({ error: 'upstream' }, /limit|quota|allocation|4006/i.test(m) ? 429 : 502);
    }
  }
};
