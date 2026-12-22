# FileStudio AI proxy

1. `npm i -g wrangler && wrangler login`
2. In this folder: `wrangler deploy`
3. Copy the Worker URL into `js/ai-config.js` (`proxyUrl`) and redeploy the site.
4. Edit `ALLOWED_ORIGINS` in `fs-ai-proxy.js` if your site address differs.

No API key is stored anywhere: the Worker uses the Workers AI binding. Users need no key either.
The free allocation is shared by all users and can run out; the app then tells people and keeps working locally.
Swap the provider by replacing the `env.AI.run(...)` call (Groq, Cerebras, Mistral, Hugging Face routed requests all use OpenAI-style chat) and keep that provider's key in `wrangler secret put`, never in the site.
