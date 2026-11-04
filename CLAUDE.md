# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

"kelime-karti" (Turkish for "word card") is an OCR flashcard app: the user uploads a photo of a book page, Tesseract.js OCRs it client-side, the user clicks a recognized word/line box on the image, the selection is translated via a free translation API, and the original/translation pair can be saved as a flippable flashcard. Everything runs in the browser — no backend.

## Commands

- `npm run dev` — start Vite dev server with HMR
- `npm run build` — production build to `dist/`
- `npm run lint` — run ESLint over the project
- `npm run preview` — preview the production build locally

There is no test suite configured in this repo.

## Architecture

The entire application logic lives in a single file: [src/App.jsx](src/App.jsx). There is no router, no component directory, and no state management library — just one `App` component plus a `Flashcard` component and a set of pure helper functions, all in one file. When making changes, keep this in mind rather than assuming logic is split across multiple files/directories.

Key pieces inside `App.jsx`, in the order data flows through them:

1. **OCR extraction** (`processQueue`): Uses `tesseract.js`'s `createWorker` with `OEM.LSTM_ONLY` and `PSM.SPARSE_TEXT`, recognizing `eng`, `fra` and `tur` (`OCR_LANGUAGES`). The image first goes through `prepareImageForOcr`, which draws it to a canvas (applies EXIF rotation) and upscales small images to ~2400px on the long side (caps huge ones at 3200px); OCR boxes are scaled back with `scaleOcrBoxes`. Upscaling, `fra` data and sparse mode were each measured to matter a lot on photographed vocabulary tables — `SINGLE_BLOCK` produced giant boxes spanning several table rows. The worker is created and terminated per image (not reused).
2. **Box normalization** (`normalizeOcrBoxes` and friends): Tesseract's result shape is inconsistent across versions/configs, so this code tries multiple sources in priority order — direct `data.words`, nested `data.blocks` (block→paragraph→line→word), parsed `data.tsv`, parsed `data.hocr` — falling back from word-level to line-level granularity, and finally to `buildApproximateLineBoxes` (evenly-spaced synthetic boxes based on line count) if Tesseract produced no coordinates at all. `boxSource` in the UI reflects which of these paths was used — useful for debugging OCR coordinate issues.
   Word-level boxes are then post-processed: `cleanWordBoxes` drops letterless/oversized/noise boxes (table borders) and trims edge punctuation from `text` (keeping the original in `rawText`), and `sortBoxesInReadingOrder` orders them by chaining side-by-side words into line segments and stacking overlapping segments into columns — so in a table, index order stays inside one column/cell.
3. **Click-to-select overlay**: Boxes are drawn over the image, scaled from natural image pixel coordinates to percentages (see `overlayBoxes`). Taps are handled once on the overlay (`handleOverlayTap` → `findBoxAtPoint`), which picks the box under the finger or the nearest one within `TAP_TOLERANCE_PX`; the box `<button>`s only handle keyboard activation. The image can be zoomed (`ZOOM_LEVELS`), and after OCR the zoom is auto-set so a typical word is at least `MIN_TAPPABLE_WORD_PX` tall. Three selection modes: `word` (click one box), `range` (click a start box, then an end box; `buildRangeText` joins `rawText` of everything in between by index), and `multi` (toggle many boxes across pages in `multiSelections`; `buildMultiItems` merges consecutive boxes with the same `lineId` into one phrase unless split via `multiSplits`; "Translate N items" fills `bulkRows` for review and `handleBulkSave` → `addCards` saves them all).
4. **Translation** (`translateText` → `fetchTranslation`): Primary source is Google's keyless web endpoint (`translate.googleapis.com/translate_a/single?client=gtx`, unofficial, CORS-open); MyMemory is the fallback and a source of alternates. If Google returns the input unchanged it retries with `sl=auto` (wrong source language selected). Single words also go through `fetchDictionaryTranslation`: source→English dictionary entry (with part of speech) → English→target dictionary, keeping the same part of speech (fixes e.g. "arroser" → "su" → now "sulamak"). Translation cache key is versioned (`TRANSLATION_CACHE_STORAGE_KEY`); bump it when translation logic changes so stale results aren't served. Uses a `translationRequestRef` counter to discard stale results from out-of-order responses.
5. **Study**: "Review due" runs spaced repetition over due cards and updates schedules (`gradeCard`); "Practice" (`studyMode === 'practice'`, scope via `practiceScope`) quizzes any cards any time without changing schedules — needed because after a review every card is due tomorrow at the earliest. The finish screen offers "Practice these cards again". Two quiz styles (`quizStyle`, remembered in localStorage): `flip` (default; flip the card, self-grade ✓ / ✗ via `handleSelfGrade`) and `choice` (pick one of two options). In both, a missed card is re-appended to the session queue so it is asked again at the end; `studyStats` drives the finish screen and its "Practice the N I missed" button.
6. **Card persistence** (`loadSavedCards` / `persistSavedCards`): Saved cards are stored in `localStorage` under the key `ocr-flashcard-saved-cards-v1`, no backend. Cards are classified as `word` vs `sentence` by word count (`getCardType`, ignoring a leading article like "la "/"l'") and rendered in separate sections.
7. **Flashcard UI**: `Flashcard` is a flip card (CSS `rotateY` on `transformStyle: preserve-3d`) showing original text on the front and translation on the back.

All styling is inline JS style objects (the `styles` object at the bottom of `App.jsx`) — there is no CSS module or styled-components setup for component styling; `src/index.css`/`src/App.css` only carry minimal global/reset styles.

## Self-hosted OCR assets & Android app

- Tesseract's worker, WASM core and `eng`/`tur` language data are self-hosted under `public/tesseract/` (copied from `node_modules` by `scripts/copy-ocr-assets.mjs` on `predev`/`prebuild`, gitignored) and wired in via `TESSERACT_PATHS` in `App.jsx`. Don't fall back to the jsDelivr CDN defaults — it is unreachable for some users, and the Android app must work offline.
- `vite.config.js` uses `base: './'` so the same build works on GitHub Pages (`/FlashCardApp/`) and inside the Android app.
- The Android app is a Capacitor wrapper around `dist/` (`capacitor.config.json`, `android/`). `npm run android:sync` rebuilds and copies the web app into the Android project.
- `.github/workflows/android-apk.yml` builds a debug-signed APK using the committed `android/app/kelimekarti-debug.keystore` (fixed key so new APKs install over old ones without wiping saved cards) and publishes it as the latest GitHub release. `.github/workflows/deploy-pages.yml` deploys the website to GitHub Pages.

## Notes for making changes

- Supported OCR languages (`OCR_LANGUAGES`) and translation languages (`TRANSLATION_LANGUAGES`) are separate lists — adding a new UI translation language does not add OCR support for it, and vice versa.
- Because box detection falls through several formats, when fixing OCR box issues check which `source` is actually being hit (log/inspect `boxSource`) before changing normalization logic — the bug may be in a fallback path that only triggers for certain images/configs.
- Both translation endpoints are unauthenticated and rate-limited; there's no retry/backoff logic. Bulk translation runs 3 requests at a time. When testing, stub them rather than hammering the real services.
