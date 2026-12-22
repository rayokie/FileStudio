# FileStudio v5

An installable, offline-first web app for turning photos and documents into clean PDFs. Files are processed on your device.

## What it can do
- Convert photos, PDFs and documents (Word, EPUB, OpenDocument and more) to PDF
- Reorder, crop, straighten, enhance and edit pages
- Read text from images (OCR) and make PDFs searchable
- Suggest file names from document content
- Work offline as an installed app

## New in v5 (compared with v4)
- Scanner, page editor and batch crop
- OCR with searchable or retyped text in PDFs
- Smart file naming, with optional offline or online AI
- Settings page with privacy controls, themes, colours and wallpaper
- Redesigned page size picker, file list and share/download prompt
- New tactile haptics and touch sounds

## AI
- **Built-in:** works everywhere, no download.
- **Offline:** Qwen2.5 0.5B. Needs a WebGPU browser and a one-time download.
- **Online:** optional. Use your own API key or your own proxy (see `server/`).

## Run or deploy
Upload this folder to any HTTPS host, such as GitHub Pages. To try it locally: `python3 -m http.server`.

Vibration does not work on iPhone or iPad browsers. Sounds still do.
