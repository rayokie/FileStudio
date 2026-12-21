# FileStudio AI: architecture, evaluation, status (v5.3)

## What is built and tested here
| Area | Status |
|---|---|
| AI modes Off / Local / Online / Auto, one interface (`js/ai/core.js`) | Built. Routing, consent and fallbacks tested in headless Chromium against a mock provider. |
| Consent: stored per provider, revocable, Auto asks every visit, declining sends zero requests | Built and tested. |
| Hardware detection, Low / Mid / High profile, manual override, CPU speed test, measured tokens/s | Built. Detection tested; no real GPU in the test sandbox. |
| Local LLM: WebLLM 0.2.79 in a module worker, device-based model choice, download confirmation, unload when idle or backgrounded, cache removal | Built. **Not run end to end**: the sandbox has no WebGPU or internet. Test on a real phone first. |
| Online provider adapter: Cloudflare Worker proxy (no key in the client) + own-key | Built. Worker not deployed or run (needs your Cloudflare account). |
| Document-aware assistant with retrieval, JSON actions that need a tap | Built and tested against the mock. |
| AI file naming (online + local), alternatives, reason, capped confidence, ID documents never sent online | Built. |
| Personalization: IndexedDB corrections, review / delete / reset, local-only | Built and tested. |
| Text in PDF: searchable layer and typed pages (v5.2) | Built, not run with real jsPDF/Tesseract in the sandbox. |

## Not built yet (and why)
PaddleOCR, Scribe.js, OpenCV.js, layout-detection models, hybrid reconstruction with handwriting regions, editable DOCX reconstruction, AI image-enhancement suggestions, progressive PDF rendering. Each needs real downloads and device testing that this environment cannot do, and shipping unverified versions would break the "no placeholders" rule. See the plan below.

## Provider findings (checked December 2026)
* **Hugging Face Inference Providers**: free accounts get under $0.10 of credits per month, per account. A shared token for all visitors would be empty almost immediately, so it is not viable as a keyless free service. It suits users who bring their own HF account.
* **Cloudflare Workers AI**: free allocation of 10,000 "neurons" per day per account, reachable through a Worker binding with no API key. Chosen as the default proxy target. The allocation is shared by all users and can run out. Confirm models and data-use terms in your dashboard before launch.
* **Groq, Cerebras, Mistral, Google AI Studio, GitHub Models**: free tiers exist but need a developer key held server-side; some free tiers may use prompts for product improvement (Google, Mistral), which conflicts with a privacy-first app. Fit the same proxy by swapping one call.
* **Keyless public inference does not exist** in a form that is both legitimate and reliable. A free service for all users needs one small server you control. That is what `server/` is.

## Local model choices (IDs and memory from WebLLM's own list)
Qwen2.5-0.5B (945 MB GPU, Apache-2.0), Qwen2.5-1.5B (1.6 GB, Apache-2.0), Llama-3.2-3B (2.26 GB, Meta community licence). q4f16 builds need the `shader-f16` GPU feature; others use q4f32. WebLLM needs WebGPU: devices without it get no local LLM (the built-in rules and TinyML classifier still run). A Transformers.js WASM text model is the candidate fallback for a later phase.

## Honest limits
* Browsers hide chipset and free RAM. Profiles are cautious estimates corrected by measured speed.
* Saving corrections is personalization, not neural-network training.
* A small model's self-reported confidence is weak evidence. The UI caps it and shows low confidence as low.
* Handwriting recovery from raster images cannot be perfect. Nothing replaces handwriting with typed text without an explicit user choice (Typed pages is opt-in per conversion).

## Plan for the remaining phases
1. OCR upgrade: evaluate PaddleOCR (ONNX Runtime Web) vs Tesseract on real photos, keep Tesseract as the fallback. 2. Hybrid reconstruction: per-region confidence, keep image crops for handwriting, stamps, signatures. 3. Format advice and image-quality analysis with Canvas first, OpenCV.js only if it beats Canvas on real scans. 4. PDF.js progressive rendering and off-screen page recycling. Each phase ships only after device testing.
