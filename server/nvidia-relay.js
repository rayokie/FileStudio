// Cloudflare Worker: lets your site call NVIDIA, which blocks direct browser requests. It stores no key.
const SITE = 'https://YOUR-NAME.github.io';   // change to your site's address (no path, no slash at the end)
export default {
    async fetch(req) {
        const cors = { 'access-control-allow-origin': SITE, 'access-control-allow-headers': 'authorization, content-type', 'access-control-allow-methods': 'POST' };
        if (req.headers.get('origin') !== SITE) return new Response('Forbidden', { status: 403 });
        if (req.method === 'OPTIONS') return new Response(null, { headers: cors });
        if (req.method !== 'POST') return new Response('Not allowed', { status: 405, headers: cors });
        const res = await fetch('https://integrate.api.nvidia.com/v1/chat/completions', { method: 'POST', body: req.body,
            headers: { authorization: req.headers.get('authorization') || '', 'content-type': 'application/json' } });
        return new Response(res.body, { status: res.status, headers: { ...cors, 'content-type': 'application/json' } });
    }
};
