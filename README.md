# FileStudio v6

Private, offline-first file converter PWA (Images & Documents to PDF, PDF to JPG) with unified **FileStudio AI**.

## What's New in v6
- **Master FileStudio AI Kill-Switch**: Turn FileStudio AI completely off in Settings to disable all AI features (online & offline OCR, smart renaming, OCR editor, AI rendering, Ask AI, and learning).
- **Online AI (API Key Only) & Offline AI**: Choose between **Online AI** (using your own Gemini, Groq, or NVIDIA API key with priority ordering and daily quota tracking) and **Offline AI** (100% on-device OCR, SmartRename, learned rendering, and optional WebLLM). The legacy keyless online proxy is completely removed.
- **Import First, Start Converting When Ready**: No automatic OCR or API calls on file import. Add all your files first, click **Start Converting**, let AI read & suggest multiple tailored filenames, pick your favorite (or open the OCR Editor), and export to PDF with Share or Download.
- **Integrated OCR Editing Menu**: Accessible directly from the workspace, the pre-convert review modal, and Settings. Edit text blocks, numbering, marks, ink colors, ruled paper, and handwriting font (`Caveat`), or run one-tap AI typo cleanup.
- **Offline AI Learning (Distillation)**: Every Online AI run and every manual OCR/name edit teaches Offline AI vocabulary, typo fixes, naming habits, and per-category rendering layouts on your device.
