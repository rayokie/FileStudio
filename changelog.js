// ONE place to edit for every release: bump `version`, add what changed, then upload all files.
// The service worker reads this file too, so changing it is what tells installed apps "a new version is ready".
// level: big = most important, mid = useful, small = nice touches. `simple` is for everyone, `nerd` is for the curious.
self.CHANGELOG = {
  version: '4',
  build: 2,
  date: '12 Dec 2026',
  items: [
    { level: 'big', title: 'Documents keep their original look',
      simple: 'Word, EPUB and OpenDocument files keep their bold and italic text, font sizes, text colours, alignment and typeface. Word headers and footers, including page numbers, appear on every page.',
      nerd: 'DOCX run reader (b/i/sz/color/rFonts, PAGE fields, header/footer parts); EPUB/HTML CSS subset (text-align, font-weight/style, font-size in px/pt/em/%, color, font-family) applied with querySelectorAll; dominant-run style per paragraph; serif/mono mapped to Times/Courier.' },
    { level: 'big', title: 'Book covers and SVG pictures show up',
      simple: 'EPUB cover pages built from SVG now include their picture instead of coming out blank.',
      nerd: 'SVG <image> hrefs are inlined as data: URLs before serialisation.' },
    { level: 'mid', title: 'Faster with large files',
      simple: 'Big documents show their reading progress, and each picture is decoded only once even when it appears on many pages. Memory is freed after each conversion.',
      nerd: 'Per-archive image cache (WeakMap), periodic tick() during DOCX parsing, progress callback, blocks released in convert finally.' },
    { level: 'mid', title: 'Repeated table headers and cleaner layout',
      simple: 'Tables that run onto a new page repeat their header row. The whole app now uses one consistent set of colours, corners and spacing.',
      nerd: 'Header row re-painted on page breaks in vector and raster paths; style.css consolidated into one token set with no !important overrides.' }
  ]
};
