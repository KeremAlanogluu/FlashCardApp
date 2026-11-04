import { useEffect, useMemo, useRef, useState } from 'react';
import { createWorker, OEM, PSM } from 'tesseract.js';
import pdfWorkerSrc from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url';

// pdf.js is loaded lazily (and from its legacy build, which polyfills newer JS APIs)
// so an older Android WebView can't crash the whole app at startup.
let pdfjsLibPromise;
function loadPdfjs() {
  pdfjsLibPromise ??= import('pdfjs-dist/legacy/build/pdf.mjs').then((pdfjsLib) => {
    pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerSrc;
    return pdfjsLib;
  });
  return pdfjsLibPromise;
}

const OCR_LANGUAGES = ['eng', 'fra', 'tur'];

// Tesseract assets are self-hosted (copied by scripts/copy-ocr-assets.mjs) instead of
// loaded from cdn.jsdelivr.net, so OCR works where that CDN is blocked and offline in the APK.
const tesseractAssetUrl = (path) =>
  new URL(`${import.meta.env.BASE_URL}tesseract/${path}`, window.location.href).href;
const TESSERACT_PATHS = {
  workerPath: tesseractAssetUrl('worker.min.js'),
  corePath: tesseractAssetUrl('core'),
  langPath: tesseractAssetUrl('lang'),
  workerBlobURL: false,
  cacheMethod: 'none',
  // Android's asset packager decompresses *.gz files and drops the extension,
  // so inside the APK the language data is plain .traineddata.
  gzip: !window.Capacitor?.isNativePlatform?.(),
};
const PDF_RENDER_SCALE = 2.5;

const TRANSLATION_LANGUAGES = [
  { code: 'tr', label: 'Turkish' },
  { code: 'en', label: 'English' },
  { code: 'fr', label: 'French' },
];

const SAVED_CARDS_STORAGE_KEY = 'ocr-flashcard-saved-cards-v1';
// v3: switched to Google translations; v2 entries hold the worse MyMemory results.
const TRANSLATION_CACHE_STORAGE_KEY = 'ocr-flashcard-translation-cache-v3';
const THEME_STORAGE_KEY = 'ocr-flashcard-theme-v1';
const QUIZ_STYLE_STORAGE_KEY = 'ocr-flashcard-quiz-style-v1';

const palettes = {
  light: {
    pageBg: '#f5f7fb',
    text: '#172033',
    textMuted: '#68758c',
    textSecondary: '#35405a',
    surface: '#ffffff',
    border: '#d9e0eb',
    borderStrong: '#cbd7e8',
    trackBg: '#dce3ef',
    accent: '#175ddc',
    accentText: '#ffffff',
    accentTint: '#eef5ff',
    accentTintStrong: '#eef3fb',
    accentSoft: 'rgba(23, 93, 220, 0.1)',
    rangeSelectedBg: 'rgba(23, 93, 220, 0.24)',
    boxOutline: 'rgba(23, 93, 220, 0.28)',
    success: '#17643a',
    successText: '#ffffff',
    successBorder: '#b8d6c2',
    successTint: '#f1fbf4',
    successTextStrong: '#23352b',
    successMutedText: '#4f6258',
    danger: 'rgba(220, 38, 38, 0.9)',
    dangerText: '#ffffff',
    dangerTint: 'rgba(220, 38, 38, 0.12)',
    warning: '#92650c',
    warningText: '#92650c',
    warningTint: '#fdf3d9',
    warningBorder: '#e6c877',
    shadow: 'rgba(23, 32, 51, 0.12)',
    deleteBorder: 'rgba(23, 32, 51, 0.16)',
    placeholderBorder: '#b8c2d2',
    dividerSoft: '#e3e9f2',
    emptyBorder: '#d0d8e5',
    inputBorder: '#a7c7b3',
    flashcardFrontBg: '#f8fbff',
  },
  dark: {
    pageBg: '#0f1117',
    text: '#e7eaf1',
    textMuted: '#96a0b3',
    textSecondary: '#c3cad9',
    surface: '#1a1d27',
    border: '#2b2f3d',
    borderStrong: '#3a3f52',
    trackBg: '#242835',
    accent: '#5b93ff',
    accentText: '#0b1220',
    accentTint: 'rgba(91, 147, 255, 0.14)',
    accentTintStrong: 'rgba(91, 147, 255, 0.12)',
    accentSoft: 'rgba(91, 147, 255, 0.18)',
    rangeSelectedBg: 'rgba(91, 147, 255, 0.3)',
    boxOutline: 'rgba(91, 147, 255, 0.35)',
    success: '#4ade80',
    successText: '#08130d',
    successBorder: '#2f5a43',
    successTint: 'rgba(74, 222, 128, 0.1)',
    successTextStrong: '#bcead0',
    successMutedText: '#93b0a0',
    danger: 'rgba(248, 113, 113, 0.9)',
    dangerText: '#2a0b0d',
    dangerTint: 'rgba(248, 113, 113, 0.16)',
    warning: '#f3d27a',
    warningText: '#f3d27a',
    warningTint: 'rgba(243, 210, 122, 0.14)',
    warningBorder: 'rgba(243, 210, 122, 0.5)',
    shadow: 'rgba(0, 0, 0, 0.5)',
    deleteBorder: 'rgba(231, 234, 241, 0.2)',
    placeholderBorder: '#3a3f52',
    dividerSoft: '#2b2f3d',
    emptyBorder: '#333a4d',
    inputBorder: '#3d6b52',
    flashcardFrontBg: '#1b2130',
  },
};

function loadTheme() {
  if (typeof window === 'undefined') return 'light';

  try {
    const storedTheme = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (storedTheme === 'light' || storedTheme === 'dark') return storedTheme;
  } catch (error) {
    console.error(error);
  }

  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

const LEITNER_INTERVALS_DAYS = [1, 2, 4, 8, 16];

function addDays(date, days) {
  const next = new Date(date);
  next.setDate(next.getDate() + days);
  return next;
}

function createSchedule() {
  return {
    box: 1,
    dueAt: new Date().toISOString(),
    lastReviewedAt: null,
  };
}

function isCardDue(card, now = new Date()) {
  return new Date(card.dueAt ?? 0) <= now;
}

function gradeCard(card, knewIt) {
  const now = new Date();
  const nextBox = knewIt ? Math.min((card.box ?? 1) + 1, LEITNER_INTERVALS_DAYS.length) : 1;

  return {
    ...card,
    box: nextBox,
    dueAt: addDays(now, LEITNER_INTERVALS_DAYS[nextBox - 1]).toISOString(),
    lastReviewedAt: now.toISOString(),
  };
}

const FALLBACK_DISTRACTORS = {
  tr: ['ev', 'kitap', 'su', 'zaman', 'gece', 'sokak', 'deniz'],
  en: ['house', 'book', 'water', 'time', 'night', 'street', 'sea'],
  fr: ['maison', 'livre', 'eau', 'temps', 'nuit', 'rue', 'mer'],
};

function pickFallbackDistractor(languageCode, excludeText) {
  const pool = (FALLBACK_DISTRACTORS[languageCode] ?? FALLBACK_DISTRACTORS.en).filter(
    (word) => word.toLowerCase() !== cleanText(excludeText).toLowerCase(),
  );

  return pool[Math.floor(Math.random() * pool.length)] ?? `${excludeText}?`;
}

function pickDistractor(pool, currentCard, textField, languageField) {
  const candidates = pool.filter(
    (candidate) =>
      candidate.id !== currentCard.id &&
      candidate[languageField] === currentCard[languageField] &&
      cleanText(candidate[textField]).toLowerCase() !==
        cleanText(currentCard[textField]).toLowerCase(),
  );

  if (candidates.length === 0) return null;
  return candidates[Math.floor(Math.random() * candidates.length)][textField];
}

function buildStudyEntry(card, direction, pool) {
  const showOriginal =
    direction === 'mixed' ? Math.random() < 0.5 : direction === 'original-to-translated';

  const promptText = showOriginal ? card.originalText : card.translatedText;
  const promptLanguage = showOriginal ? card.sourceLanguage : card.targetLanguage;
  const answerText = showOriginal ? card.translatedText : card.originalText;
  const answerLanguage = showOriginal ? card.targetLanguage : card.sourceLanguage;
  const answerField = showOriginal ? 'translatedText' : 'originalText';
  const answerLanguageField = showOriginal ? 'targetLanguage' : 'sourceLanguage';

  const distractor =
    pickDistractor(pool, card, answerField, answerLanguageField) ??
    pickFallbackDistractor(answerLanguage, answerText);

  return {
    cardId: card.id,
    cardType: card.type ?? getCardType(card.originalText),
    promptText,
    promptLanguage,
    answerLanguage,
    correctAnswer: answerText,
    options: [answerText, distractor].sort(() => Math.random() - 0.5),
  };
}

function formatDueLabel(dueAt) {
  const dueDay = new Date(dueAt);
  dueDay.setHours(0, 0, 0, 0);
  const today = new Date();
  today.setHours(0, 0, 0, 0);

  const diffDays = Math.round((dueDay.getTime() - today.getTime()) / 86400000);

  if (diffDays <= 0) return 'Due now';
  if (diffDays === 1) return 'Due tomorrow';
  return `Due in ${diffDays} days`;
}

function createPageId() {
  return `page-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function createPage(file) {
  return {
    id: createPageId(),
    name: file.name,
    file,
    imageUrl: URL.createObjectURL(file),
    status: 'pending',
    progress: 0,
    statusMessage: 'Queued',
    boxes: [],
    ocrText: '',
    boxSource: null,
    metrics: { naturalWidth: 0, naturalHeight: 0 },
  };
}

function isPdfFile(file) {
  return file.type === 'application/pdf' || /\.pdf$/i.test(file.name ?? '');
}

async function renderPdfPageToImageFile(pdf, pageNumber, baseName) {
  const page = await pdf.getPage(pageNumber);
  const viewport = page.getViewport({ scale: PDF_RENDER_SCALE });

  const canvas = document.createElement('canvas');
  canvas.width = viewport.width;
  canvas.height = viewport.height;
  const context = canvas.getContext('2d');

  await page.render({ canvasContext: context, viewport }).promise;

  const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
  if (!blob) return null;

  return new File([blob], `${baseName}-p${pageNumber}.png`, { type: 'image/png' });
}

async function importPdfPages(file, onPageReady) {
  const arrayBuffer = await file.arrayBuffer();
  const pdfjsLib = await loadPdfjs();
  const pdf = await pdfjsLib.getDocument({ data: arrayBuffer }).promise;
  const baseName = file.name.replace(/\.pdf$/i, '');

  for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber += 1) {
    const imageFile = await renderPdfPageToImageFile(pdf, pageNumber, baseName);
    if (imageFile) onPageReady(imageFile);
  }
}

function hasUsableBbox(item) {
  return (
    item?.bbox &&
    Number.isFinite(item.bbox.x0) &&
    Number.isFinite(item.bbox.y0) &&
    Number.isFinite(item.bbox.x1) &&
    Number.isFinite(item.bbox.y1) &&
    item.bbox.x1 > item.bbox.x0 &&
    item.bbox.y1 > item.bbox.y0
  );
}

function cleanText(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function getLanguageLabel(code) {
  return TRANSLATION_LANGUAGES.find((language) => language.code === code)?.label ?? code;
}

// A leading article doesn't make a vocabulary entry a phrase: "la binette" is one word.
const LEADING_ARTICLE = /^(le|la|les|un|une|des|du|the|a|an|to)\s+|^l['’]/i;

function getCardType(text) {
  const wordCount = cleanText(text).replace(LEADING_ARTICLE, '').split(/\s+/).filter(Boolean).length;
  return wordCount <= 1 ? 'word' : 'sentence';
}

function buildRangeText(items, startIndex, endIndex) {
  const minIndex = Math.min(startIndex, endIndex);
  const maxIndex = Math.max(startIndex, endIndex);

  return cleanText(
    items
      .slice(minIndex, maxIndex + 1)
      .map((item) => item.rawText ?? item.text)
      .join(' '),
  );
}

function loadSavedCards() {
  if (typeof window === 'undefined') return [];

  try {
    const rawCards = window.localStorage.getItem(SAVED_CARDS_STORAGE_KEY);
    if (!rawCards) return [];

    const parsedCards = JSON.parse(rawCards);
    if (!Array.isArray(parsedCards)) return [];

    return parsedCards.map((card) => ({
      ...card,
      type: card.type ?? getCardType(card.originalText),
      box: card.box ?? 1,
      dueAt: card.dueAt ?? new Date().toISOString(),
      lastReviewedAt: card.lastReviewedAt ?? null,
    }));
  } catch (error) {
    console.error(error);
    return [];
  }
}

function persistSavedCards(cards) {
  if (typeof window === 'undefined') return;

  try {
    window.localStorage.setItem(SAVED_CARDS_STORAGE_KEY, JSON.stringify(cards));
  } catch (error) {
    console.error(error);
  }
}

function loadTranslationCache() {
  if (typeof window === 'undefined') return {};

  try {
    const raw = window.localStorage.getItem(TRANSLATION_CACHE_STORAGE_KEY);
    if (!raw) return {};

    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (error) {
    console.error(error);
    return {};
  }
}

function persistTranslationCache(cache) {
  if (typeof window === 'undefined') return;

  try {
    window.localStorage.setItem(TRANSLATION_CACHE_STORAGE_KEY, JSON.stringify(cache));
  } catch (error) {
    console.error(error);
  }
}

function getTranslationCacheKey(source, text) {
  return `${source}::${cleanText(text).toLowerCase()}`;
}

// MyMemory's `match` score reflects how similar the query is to the memory
// entry it found, not whether the translation is correct — a bad community
// entry that exactly matches the query still scores match:1. So we only use
// it to flag "no memory hit, this is raw machine translation" (very low
// match), not as a general correctness signal.
function pickBestTranslation(result) {
  const primaryText = cleanText(result?.responseData?.translatedText);
  const primaryMatch = Number(result?.responseData?.match);
  const candidates = [];

  if (primaryText) {
    candidates.push({ text: primaryText, match: Number.isFinite(primaryMatch) ? primaryMatch : 0 });
  }

  if (Array.isArray(result?.matches)) {
    for (const candidate of result.matches) {
      const text = cleanText(candidate?.translation);
      const match = Number(candidate?.match);
      if (text) candidates.push({ text, match: Number.isFinite(match) ? match : 0 });
    }
  }

  if (candidates.length === 0) {
    return { text: 'No translation result found.', confidence: null, alternates: [] };
  }

  const bestByText = new Map();
  for (const candidate of candidates) {
    const key = candidate.text.toLowerCase();
    if (!bestByText.has(key) || bestByText.get(key).match < candidate.match) {
      bestByText.set(key, candidate);
    }
  }

  const ranked = [...bestByText.values()].sort((a, b) => b.match - a.match);
  const best = ranked[0];
  const alternates = ranked
    .slice(1, 3)
    .map((candidate) => candidate.text);

  return { text: best.text, confidence: best.match, alternates };
}

const NO_TRANSLATION = 'No translation result found.';

// Google's free web endpoint gives far better translations than MyMemory for vocabulary
// ("le calcul mental" -> "zihinsel aritmetik" instead of "zihinsel hesaplama", "la binette" ->
// "çapa" instead of leaving it untranslated). It is unofficial and keyless, so MyMemory stays
// as the fallback and as a source of alternative suggestions.
async function fetchGoogle(text, source, target) {
  const endpoint =
    'https://translate.googleapis.com/translate_a/single?client=gtx&dt=t&dt=bd' +
    `&sl=${encodeURIComponent(source)}&tl=${encodeURIComponent(target)}&q=${encodeURIComponent(text)}`;
  const response = await fetch(endpoint);
  if (!response.ok) throw new Error(`Google translate responded ${response.status}`);

  const data = await response.json();
  const translated = cleanText(
    (Array.isArray(data?.[0]) ? data[0] : []).map((part) => part?.[0] ?? '').join(''),
  );
  // Dictionary entries (only for some language pairs): [[partOfSpeech, [terms...]], ...]
  const dictionary = (Array.isArray(data?.[1]) ? data[1] : [])
    .map((entry) => ({ pos: entry?.[0], terms: Array.isArray(entry?.[1]) ? entry[1].map(cleanText) : [] }))
    .filter((entry) => entry.pos && entry.terms.length);
  return { text: translated, dictionary };
}

async function fetchGoogleTranslation(text, source, target) {
  return (await fetchGoogle(text, source, target)).text;
}

// Single words without context are where machine translation fails most ("arroser" -> "su",
// "désherber" -> "esrar"). Google has no French->Turkish dictionary, but it does have
// French->English and English->Turkish ones that know the part of speech, so look the word up
// through English and keep the meaning with the same part of speech
// (arroser: verb "water" -> verb "sulamak").
async function fetchDictionaryTranslation(word, source, target) {
  if (source === 'en' || target === 'en') {
    const direct = await fetchGoogle(word, source, target);
    return direct.dictionary[0]?.terms[0] ? { text: direct.dictionary[0].terms[0], others: [] } : null;
  }

  const toEnglish = await fetchGoogle(word, source, 'en');
  const sourceEntry = toEnglish.dictionary[0];
  if (!sourceEntry) return null;

  const fromEnglish = await fetchGoogle(sourceEntry.terms[0], 'en', target);
  const sameKind = fromEnglish.dictionary.find((entry) => entry.pos === sourceEntry.pos);
  if (!sameKind?.terms[0]) return null;
  return { text: sameKind.terms[0], others: sameKind.terms.slice(1, 3) };
}

async function fetchMyMemoryTranslation(text, source, target) {
  const endpoint = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(
    text,
  )}&langpair=${encodeURIComponent(`${source}|${target}`)}`;
  const response = await fetch(endpoint);
  if (!response.ok) throw new Error(`MyMemory responded ${response.status}`);

  const result = await response.json();
  if (result?.responseStatus && result.responseStatus >= 400) {
    throw new Error(result?.responseDetails || 'MyMemory error');
  }
  return pickBestTranslation(result);
}

async function fetchTranslation(text, source, target, { withAlternates = false } = {}) {
  let entry = null;

  try {
    let translated = await fetchGoogleTranslation(text, source, target);
    // Unchanged output usually means the text isn't in the selected source language
    // (e.g. French text while "Turkish" is selected): let Google detect the language.
    if (translated && translated.toLowerCase() === text.toLowerCase()) {
      const detected = await fetchGoogleTranslation(text, 'auto', target);
      if (detected) translated = detected;
    }
    if (translated) entry = { text: translated, confidence: null, alternates: [] };
  } catch (error) {
    console.warn(error);
  }

  if (entry && !/\s/.test(text)) {
    try {
      const fromDictionary = await fetchDictionaryTranslation(text, source, target);
      if (fromDictionary && fromDictionary.text.toLowerCase() !== entry.text.toLowerCase()) {
        entry = { ...entry, text: fromDictionary.text, alternates: [entry.text, ...fromDictionary.others] };
      } else if (fromDictionary) {
        entry = { ...entry, alternates: fromDictionary.others };
      }
    } catch (error) {
      console.warn(error);
    }
  }

  const uniqueAlternates = (list) =>
    list
      .filter((alt) => alt && alt !== NO_TRANSLATION)
      .filter((alt) => alt.toLowerCase() !== entry.text.toLowerCase())
      .filter((alt, index, all) => all.findIndex((x) => x.toLowerCase() === alt.toLowerCase()) === index)
      .slice(0, 3);

  if (!entry || withAlternates) {
    try {
      const fallback = await fetchMyMemoryTranslation(text, source, target);
      if (!entry) {
        entry = fallback;
      } else {
        entry.alternates = [...entry.alternates, fallback.text, ...fallback.alternates];
      }
    } catch (error) {
      console.warn(error);
    }
  }

  if (entry) entry.alternates = uniqueAlternates(entry.alternates ?? []);
  return entry ?? { text: NO_TRANSLATION, confidence: null, alternates: [] };
}

function normalizeOcrItem(item, index, source) {
  if (!hasUsableBbox(item)) return null;

  const text = cleanText(item.text);
  if (!text) return null;

  return {
    id: `${source}-${index}-${item.bbox.x0}-${item.bbox.y0}`,
    source,
    text,
    confidence: Number.isFinite(item.confidence) ? item.confidence : null,
    bbox: {
      x0: item.bbox.x0,
      y0: item.bbox.y0,
      x1: item.bbox.x1,
      y1: item.bbox.y1,
    },
  };
}

function flattenBlockWords(blocks = []) {
  return blocks.flatMap((block) =>
    (block.paragraphs ?? []).flatMap((paragraph) =>
      (paragraph.lines ?? []).flatMap((line) => line.words ?? []),
    ),
  );
}

function flattenBlockLines(blocks = []) {
  return blocks.flatMap((block) =>
    (block.paragraphs ?? []).flatMap((paragraph) => paragraph.lines ?? []),
  );
}

function parseTsv(tsv = '', preferredLevel = 'word') {
  const lines = String(tsv).split(/\r?\n/).filter(Boolean);
  if (lines.length < 2) return [];

  const headers = lines[0].split('\t');
  const indexOf = (name) => headers.indexOf(name);
  const levelIndex = indexOf('level');
  const leftIndex = indexOf('left');
  const topIndex = indexOf('top');
  const widthIndex = indexOf('width');
  const heightIndex = indexOf('height');
  const confIndex = indexOf('conf');
  const textIndex = indexOf('text');

  if ([levelIndex, leftIndex, topIndex, widthIndex, heightIndex, textIndex].some((i) => i < 0)) {
    return [];
  }

  const wantedLevel = preferredLevel === 'line' ? 4 : 5;

  return lines.slice(1).map((line) => {
    const columns = line.split('\t');
    const level = Number(columns[levelIndex]);
    if (level !== wantedLevel) return null;

    const left = Number(columns[leftIndex]);
    const top = Number(columns[topIndex]);
    const width = Number(columns[widthIndex]);
    const height = Number(columns[heightIndex]);
    const text = cleanText(columns.slice(textIndex).join(' '));
    const confidence = Number(columns[confIndex]);

    return {
      text,
      confidence: Number.isFinite(confidence) ? confidence : null,
      bbox: {
        x0: left,
        y0: top,
        x1: left + width,
        y1: top + height,
      },
    };
  }).filter(Boolean);
}

function parseHocr(hocr = '', selector = '.ocrx_word') {
  if (!hocr || typeof DOMParser === 'undefined') return [];

  const doc = new DOMParser().parseFromString(hocr, 'text/html');
  return Array.from(doc.querySelectorAll(selector)).map((node) => {
    const title = node.getAttribute('title') ?? '';
    const match = title.match(/bbox\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)/);
    if (!match) return null;

    return {
      text: cleanText(node.textContent),
      confidence: null,
      bbox: {
        x0: Number(match[1]),
        y0: Number(match[2]),
        x1: Number(match[3]),
        y1: Number(match[4]),
      },
    };
  }).filter(Boolean);
}

function normalizeOcrBoxes(data) {
  const directWords = Array.isArray(data?.words) ? data.words : [];
  const blockWords = flattenBlockWords(Array.isArray(data?.blocks) ? data.blocks : []);
  const tsvWords = parseTsv(data?.tsv, 'word');
  const hocrWords = parseHocr(data?.hocr, '.ocrx_word');

  const wordSources = [
    ['word', directWords],
    ['block-word', blockWords],
    ['tsv-word', tsvWords],
    ['hocr-word', hocrWords],
  ];

  for (const [source, items] of wordSources) {
    const boxes = items
      .map((item, index) => normalizeOcrItem(item, index, source))
      .filter(Boolean);

    if (boxes.length > 0) {
      return { boxes, source };
    }
  }

  const directLines = Array.isArray(data?.lines) ? data.lines : [];
  const blockLines = flattenBlockLines(Array.isArray(data?.blocks) ? data.blocks : []);
  const tsvLines = parseTsv(data?.tsv, 'line');
  const hocrLines = parseHocr(data?.hocr, '.ocr_line');

  const lineSources = [
    ['line', directLines],
    ['block-line', blockLines],
    ['tsv-line', tsvLines],
    ['hocr-line', hocrLines],
  ];

  for (const [source, items] of lineSources) {
    const boxes = items
      .map((item, index) => normalizeOcrItem(item, index, source))
      .filter(Boolean);

    if (boxes.length > 0) {
      return { boxes, source };
    }
  }

  return { boxes: [], source: 'none' };
}

function buildApproximateLineBoxes(text, naturalWidth, naturalHeight) {
  const lines = String(text ?? '')
    .split(/\r?\n/)
    .map(cleanText)
    .filter(Boolean);

  if (!lines.length || naturalWidth <= 0 || naturalHeight <= 0) return [];

  const left = Math.round(naturalWidth * 0.06);
  const right = Math.round(naturalWidth * 0.94);
  const topMargin = Math.round(naturalHeight * 0.07);
  const bottomMargin = Math.round(naturalHeight * 0.07);
  const usableHeight = Math.max(1, naturalHeight - topMargin - bottomMargin);
  const slotHeight = usableHeight / lines.length;
  const boxHeight = Math.max(12, Math.round(slotHeight * 0.72));

  return lines.map((line, index) => {
    const y0 = Math.round(topMargin + index * slotHeight + (slotHeight - boxHeight) / 2);

    return {
      id: `approx-line-${index}`,
      source: 'approx-line',
      text: line,
      confidence: null,
      bbox: {
        x0: left,
        y0,
        x1: right,
        y1: Math.min(naturalHeight, y0 + boxHeight),
      },
    };
  });
}

// --- OCR image preparation & box post-processing -------------------------------------------

// Tesseract reads small text badly: a phone photo of a vocabulary table often has letters only
// ~10px tall. Upscaling small images (and capping huge ones for speed) gives far more and far
// better word boxes. Drawing through an <img> also applies EXIF rotation, so OCR coordinates
// always match the image the user sees.
const OCR_MIN_LONG_SIDE = 2400;
const OCR_MAX_LONG_SIDE = 3200;
const OCR_MAX_UPSCALE = 3;

function loadImageElement(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Could not load the image.'));
    img.src = url;
  });
}

async function prepareImageForOcr(imageUrl) {
  const img = await loadImageElement(imageUrl);
  const naturalWidth = img.naturalWidth || 0;
  const naturalHeight = img.naturalHeight || 0;
  const longSide = Math.max(naturalWidth, naturalHeight);

  let scale = 1;
  if (longSide > 0 && longSide < OCR_MIN_LONG_SIDE) {
    scale = Math.min(OCR_MAX_UPSCALE, OCR_MIN_LONG_SIDE / longSide);
  } else if (longSide > OCR_MAX_LONG_SIDE) {
    scale = OCR_MAX_LONG_SIDE / longSide;
  }

  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(naturalWidth * scale));
  canvas.height = Math.max(1, Math.round(naturalHeight * scale));
  const context = canvas.getContext('2d');
  context.fillStyle = '#fff';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.imageSmoothingEnabled = true;
  context.imageSmoothingQuality = 'high';
  context.drawImage(img, 0, 0, canvas.width, canvas.height);

  return { canvas, scale, naturalWidth, naturalHeight };
}

function scaleOcrBoxes(boxes, scale) {
  if (scale === 1) return boxes;
  return boxes.map((box) => ({
    ...box,
    bbox: {
      x0: box.bbox.x0 / scale,
      y0: box.bbox.y0 / scale,
      x1: box.bbox.x1 / scale,
      y1: box.bbox.y1 / scale,
    },
  }));
}

const EDGE_PUNCTUATION = /^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu;
const HAS_LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;

function median(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

const boxHeight = (box) => box.bbox.y1 - box.bbox.y0;
const boxWidth = (box) => box.bbox.x1 - box.bbox.x0;

// Removes what Tesseract invents from table borders and photo noise: boxes with no letters,
// and huge "words" spanning several rows/cells, which used to swallow taps meant for the
// real word underneath. Also trims punctuation like "binette," -> "binette".
function cleanWordBoxes(boxes, imageWidth) {
  const withText = boxes
    // Single-word taps get a clean word; range selections keep punctuation via rawText.
    .map((box) => ({ ...box, rawText: box.text, text: box.text.replace(EDGE_PUNCTUATION, '') }))
    .filter((box) => box.text && HAS_LETTER_OR_DIGIT.test(box.text));

  const typicalHeight = median(withText.map(boxHeight));
  if (!typicalHeight) return withText;

  return withText.filter((box) => {
    const height = boxHeight(box);
    if (height > typicalHeight * 2.2) return false;
    if (height < typicalHeight * 0.3) return false;
    if (imageWidth > 0 && boxWidth(box) > imageWidth * 0.6) return false;
    // Very short, near-zero-confidence fragments are almost always border/noise artifacts.
    if (box.text.length <= 2 && box.confidence !== null && box.confidence < 10) return false;
    return true;
  });
}

// Puts word boxes into reading order in a way that survives tables and tilted photos:
// 1. join words that sit side by side with a normal word gap into line segments (a wider gap,
//    like the one between two table columns, starts a new segment);
// 2. link each segment to the segment directly below it that overlaps it horizontally, which
//    chains the lines of one column/cell together;
// 3. read chain by chain (left to right), line by line.
// Range selection ("from this word to that word") relies on this order, so a sentence inside
// one table column stays in that column.
function sortBoxesInReadingOrder(boxes) {
  if (boxes.length < 2) return boxes;

  const typicalHeight = median(boxes.map(boxHeight)) || 1;
  const centerY = (box) => (box.bbox.y0 + box.bbox.y1) / 2;

  // 1. Line segments.
  const segments = [];
  [...boxes]
    .sort((a, b) => a.bbox.x0 - b.bbox.x0)
    .forEach((box) => {
      let bestSegment = null;
      let bestGap = Infinity;
      segments.forEach((segment) => {
        const last = segment.boxes[segment.boxes.length - 1];
        const gap = box.bbox.x0 - last.bbox.x1;
        const sameLine = Math.abs(centerY(box) - centerY(last)) <= typicalHeight * 0.5;
        if (sameLine && gap >= -typicalHeight * 0.5 && gap <= typicalHeight && gap < bestGap) {
          bestGap = gap;
          bestSegment = segment;
        }
      });
      if (bestSegment) bestSegment.boxes.push(box);
      else segments.push({ boxes: [box] });
    });

  segments.forEach((segment) => {
    segment.x0 = Math.min(...segment.boxes.map((box) => box.bbox.x0));
    segment.x1 = Math.max(...segment.boxes.map((box) => box.bbox.x1));
    segment.cy = segment.boxes.reduce((sum, box) => sum + centerY(box), 0) / segment.boxes.length;
    segment.next = null;
    segment.prev = null;
  });

  // 2. Link each segment to the closest overlapping segment below it.
  const byTop = [...segments].sort((a, b) => a.cy - b.cy || a.x0 - b.x0);
  byTop.forEach((segment) => {
    let best = null;
    let bestDistance = Infinity;
    byTop.forEach((candidate) => {
      if (candidate === segment || candidate.prev) return;
      const distance = candidate.cy - segment.cy;
      if (distance <= typicalHeight * 0.5 || distance > typicalHeight * 3) return;
      const overlap = Math.min(segment.x1, candidate.x1) - Math.max(segment.x0, candidate.x0);
      if (overlap <= 0) return;
      if (distance < bestDistance) {
        bestDistance = distance;
        best = candidate;
      }
    });
    if (best) {
      segment.next = best;
      best.prev = segment;
    }
  });

  // 3. Read chains from their top segment, leftmost chains first. Each box remembers its
  // segment (lineId) so multi-select can merge adjacent words of one line into a phrase.
  const ordered = [];
  let lineId = 0;
  byTop
    .filter((segment) => !segment.prev)
    .sort((a, b) => a.x0 - b.x0 || a.cy - b.cy)
    .forEach((head) => {
      for (let segment = head; segment; segment = segment.next) {
        lineId += 1;
        ordered.push(...segment.boxes.map((box) => ({ ...box, lineId })));
      }
    });

  return ordered;
}

// Finger taps are imprecise and words in a photographed table are tiny, so instead of requiring
// a hit on the exact box, pick the box under the finger (smallest if several), or else the
// closest box within a tolerance.
function findBoxAtPoint(boxes, x, y, tolerance) {
  let best = null;
  let bestScore = Infinity;

  boxes.forEach((box, index) => {
    const { x0, y0, x1, y1 } = box.bbox;
    const dx = x < x0 ? x0 - x : x > x1 ? x - x1 : 0;
    const dy = y < y0 ? y0 - y : y > y1 ? y - y1 : 0;
    // Vertical misses count double: being on the wrong line is worse than slightly beside a word.
    const distance = Math.hypot(dx, dy * 2);
    if (distance > tolerance) return;

    const score = distance === 0 ? -1 / ((x1 - x0) * (y1 - y0) || 1) : distance;
    if (score < bestScore) {
      bestScore = score;
      best = index;
    }
  });

  return best;
}

// Multi-select: words tapped one after another on the same line ("le" + "calcul" + "mental")
// become one phrase; anything else becomes separate items. `splits` holds indices where the
// user chose to break a phrase apart.
function buildMultiItems(pages, selections, splits) {
  const items = [];

  pages.forEach((page) => {
    const selected = selections[page.id];
    if (!selected?.length) return;

    const splitAt = new Set(splits[page.id] ?? []);
    const groups = [];
    [...selected]
      .sort((a, b) => a - b)
      .forEach((index) => {
        const group = groups[groups.length - 1];
        const last = group?.[group.length - 1];
        const sameLine =
          group &&
          index === last + 1 &&
          page.boxes[index]?.lineId !== undefined &&
          page.boxes[index].lineId === page.boxes[last]?.lineId;
        if (sameLine && !splitAt.has(index)) group.push(index);
        else groups.push([index]);
      });

    groups.forEach((group) => {
      const boxes = group.map((index) => page.boxes[index]).filter(Boolean);
      if (!boxes.length) return;
      const text =
        boxes.length === 1
          ? boxes[0].text
          : cleanText(boxes.map((box) => box.rawText ?? box.text).join(' ')).replace(EDGE_PUNCTUATION, '');
      if (text) items.push({ key: `${page.id}:${group[0]}`, pageId: page.id, indices: group, text });
    });
  });

  return items;
}

function TrashIcon() {
  return (
    <svg
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M3 6h18" />
      <path d="M8 6V4h8v2" />
      <path d="M6 6l1 15h10l1-15" />
      <path d="M10 11v6" />
      <path d="M14 11v6" />
    </svg>
  );
}

function SunIcon() {
  return (
    <svg
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41" />
    </svg>
  );
}

function MoonIcon() {
  return (
    <svg
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M21 12.79A9 9 0 1 1 11.21 3a7 7 0 0 0 9.79 9.79z" />
    </svg>
  );
}

function Flashcard({ card, onDelete, styles }) {
  const [isFlipped, setIsFlipped] = useState(false);
  const isSentence = card.type === 'sentence';

  const handleDelete = (event) => {
    event.stopPropagation();
    onDelete(card.id);
  };

  return (
    <article
      style={{
        ...styles.cardPerspective,
        ...(isSentence ? styles.sentenceCardPerspective : {}),
      }}
      onClick={() => setIsFlipped((current) => !current)}
      role="button"
      tabIndex={0}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          setIsFlipped((current) => !current);
        }
      }}
      aria-label={`Flip ${card.originalText} card`}
    >
      <div
        style={{
          ...styles.flashcardInner,
          transform: isFlipped ? 'rotateY(180deg)' : 'rotateY(0deg)',
        }}
      >
        <div style={{ ...styles.flashcardFace, ...styles.flashcardFront }}>
          <button
            type="button"
            onClick={handleDelete}
            title="Delete card"
            aria-label="Delete card"
            style={styles.deleteCardButton}
          >
            <TrashIcon />
          </button>
          <span style={styles.cardLanguage}>
            {isSentence ? 'Sentence/Phrase' : 'Word'} - {getLanguageLabel(card.sourceLanguage)}
          </span>
          <strong
            style={{
              ...styles.cardMainText,
              ...(isSentence ? styles.sentenceCardText : {}),
            }}
          >
            {card.originalText}
          </strong>
          <span style={styles.cardHint}>Click to flip</span>
          <span style={styles.cardScheduleInfo}>
            Box {card.box ?? 1} · {formatDueLabel(card.dueAt)}
          </span>
        </div>

        <div style={{ ...styles.flashcardFace, ...styles.flashcardBack }}>
          <button
            type="button"
            onClick={handleDelete}
            title="Delete card"
            aria-label="Delete card"
            style={styles.deleteCardButton}
          >
            <TrashIcon />
          </button>
          <span style={styles.cardLanguage}>
            {isSentence ? 'Sentence/Phrase' : 'Word'} - {getLanguageLabel(card.targetLanguage)}
          </span>
          <strong
            style={{
              ...styles.cardMainText,
              ...(isSentence ? styles.sentenceCardText : {}),
            }}
          >
            {card.translatedText}
          </strong>
          <span style={styles.cardHint}>Click to go back to original</span>
        </div>
      </div>
    </article>
  );
}

const ZOOM_LEVELS = [1, 1.5, 2, 3, 4];
const TAP_TOLERANCE_PX = 22;
const MIN_TAPPABLE_WORD_PX = 18;

function App() {
  const imageRef = useRef(null);
  const overlayRef = useRef(null);
  const [zoomIndex, setZoomIndex] = useState(0);
  const translationRequestRef = useRef(0);
  const pagesRef = useRef([]);
  const isProcessingRef = useRef(false);

  const [theme, setTheme] = useState(() => loadTheme());
  const [pages, setPages] = useState([]);
  const [activePageId, setActivePageId] = useState(null);
  const [isImportingFiles, setIsImportingFiles] = useState(false);
  const [selectedText, setSelectedText] = useState(null);
  const [selectionMode, setSelectionMode] = useState('word');
  const [rangeStartIndex, setRangeStartIndex] = useState(null);
  const [selectedRange, setSelectedRange] = useState(null);
  const [lastSelectedIndex, setLastSelectedIndex] = useState(null);
  const [translatedText, setTranslatedText] = useState('');
  const [translations, setTranslations] = useState({});
  const [isTranslating, setIsTranslating] = useState(false);
  const [sourceLanguage, setSourceLanguage] = useState('tr');
  const [targetLanguage, setTargetLanguage] = useState('en');
  const [savedCards, setSavedCards] = useState(() => loadSavedCards());
  const [translationCache, setTranslationCache] = useState(() => loadTranslationCache());
  const [multiSelections, setMultiSelections] = useState({}); // pageId -> box indices
  const [multiSplits, setMultiSplits] = useState({}); // pageId -> indices that start a new item
  const [bulkRows, setBulkRows] = useState(null); // review list after "translate all"
  const [bulkMessage, setBulkMessage] = useState('');
  const bulkRequestRef = useRef(0);
  const [isStudyOpen, setIsStudyOpen] = useState(false);
  const [studyDirection, setStudyDirection] = useState('original-to-translated');
  const [studyQueue, setStudyQueue] = useState([]);
  // 'due' = spaced-repetition review (updates schedules); 'practice' = free practice of any
  // cards, any time, without touching their schedules.
  const [studyMode, setStudyMode] = useState('due');
  const [lastStudyCardIds, setLastStudyCardIds] = useState([]);
  const [studyIndex, setStudyIndex] = useState(0);
  const [selectedStudyOption, setSelectedStudyOption] = useState(null);
  // 'choice' = pick the right answer out of two; 'flip' = flip the card and self-grade ✓ / ✗.
  const [quizStyle, setQuizStyle] = useState(() => {
    try {
      return window.localStorage.getItem(QUIZ_STYLE_STORAGE_KEY) === 'choice' ? 'choice' : 'flip';
    } catch {
      return 'flip';
    }
  });
  const [isStudyFlipped, setIsStudyFlipped] = useState(false);
  const [studyStats, setStudyStats] = useState({ known: 0, unknown: 0, firstTry: 0, total: 0, missed: [] });

  const styles = useMemo(() => createStyles(palettes[theme]), [theme]);
  const activePage = pages.find((page) => page.id === activePageId) ?? null;
  const canDrawBoxes = Boolean(
    activePage && activePage.metrics.naturalWidth > 0 && activePage.metrics.naturalHeight > 0,
  );

  const targetLanguageOptions = useMemo(
    () => TRANSLATION_LANGUAGES.filter((language) => language.code !== sourceLanguage),
    [sourceLanguage],
  );
  const wordCards = useMemo(
    () => savedCards.filter((card) => (card.type ?? getCardType(card.originalText)) === 'word'),
    [savedCards],
  );
  const sentenceCards = useMemo(
    () =>
      savedCards.filter(
        (card) => (card.type ?? getCardType(card.originalText)) === 'sentence',
      ),
    [savedCards],
  );
  const dueCards = useMemo(() => savedCards.filter((card) => isCardDue(card)), [savedCards]);
  const [practiceScope, setPracticeScope] = useState('all');
  const practiceCards = useMemo(() => {
    if (practiceScope === 'word') return wordCards;
    if (practiceScope === 'sentence') return sentenceCards;
    if (practiceScope === 'recent') {
      return [...savedCards]
        .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
        .slice(0, 20);
    }
    return savedCards;
  }, [practiceScope, savedCards, wordCards, sentenceCards]);
  const currentStudyEntry = studyQueue[studyIndex];

  const multiSelectedOnPage = useMemo(
    () => new Set(activePage ? (multiSelections[activePage.id] ?? []) : []),
    [activePage, multiSelections],
  );
  const multiItems = useMemo(
    () => buildMultiItems(pages, multiSelections, multiSplits),
    [pages, multiSelections, multiSplits],
  );

  const overlayBoxes = useMemo(() => {
    if (!canDrawBoxes || !activePage) return [];

    const { naturalWidth, naturalHeight } = activePage.metrics;

    return activePage.boxes.map((box, index) => {
      const left = (box.bbox.x0 / naturalWidth) * 100;
      const top = (box.bbox.y0 / naturalHeight) * 100;
      const width = ((box.bbox.x1 - box.bbox.x0) / naturalWidth) * 100;
      const height = ((box.bbox.y1 - box.bbox.y0) / naturalHeight) * 100;
      const isInSelectedRange =
        selectedRange &&
        index >= Math.min(selectedRange.start, selectedRange.end) &&
        index <= Math.max(selectedRange.start, selectedRange.end);
      const isHighlighted =
        rangeStartIndex === index ||
        isInSelectedRange ||
        lastSelectedIndex === index ||
        (selectionMode === 'multi' && multiSelectedOnPage.has(index));

      return {
        ...box,
        index,
        isHighlighted,
        style: {
          left: `${left}%`,
          top: `${top}%`,
          width: `${width}%`,
          height: `${height}%`,
        },
      };
    });
  }, [activePage, canDrawBoxes, lastSelectedIndex, rangeStartIndex, selectedRange, selectionMode, multiSelectedOnPage]);

  const updatePages = (updater) => {
    const nextPages = typeof updater === 'function' ? updater(pagesRef.current) : updater;
    pagesRef.current = nextPages;
    setPages(nextPages);
  };

  useEffect(() => {
    return () => {
      pagesRef.current.forEach((page) => URL.revokeObjectURL(page.imageUrl));
    };
  }, []);

  useEffect(() => {
    persistSavedCards(savedCards);
  }, [savedCards]);

  useEffect(() => {
    persistTranslationCache(translationCache);
  }, [translationCache]);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;

    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, theme);
    } catch (error) {
      console.error(error);
    }
  }, [theme]);

  useEffect(() => {
    if (sourceLanguage === targetLanguage) {
      const nextTarget = TRANSLATION_LANGUAGES.find(
        (language) => language.code !== sourceLanguage,
      );

      if (nextTarget) setTargetLanguage(nextTarget.code);
    }
  }, [sourceLanguage, targetLanguage]);

  useEffect(() => {
    if (selectedText) translateText(selectedText, sourceLanguage, targetLanguage);
  }, [sourceLanguage, targetLanguage]);

  useEffect(() => {
    setTranslatedText(translations[targetLanguage]?.text ?? '');
  }, [targetLanguage, translations]);

  useEffect(() => {
    const imageElement = imageRef.current;
    const pageId = activePage?.id;
    if (!imageElement || !pageId) return undefined;

    const updateMetrics = () => {
      const dims = {
        naturalWidth: imageElement.naturalWidth || 0,
        naturalHeight: imageElement.naturalHeight || 0,
      };

      updatePages((currentPages) =>
        currentPages.map((page) => (page.id === pageId ? { ...page, metrics: dims } : page)),
      );
    };

    updateMetrics();

    const observer = new ResizeObserver(updateMetrics);
    observer.observe(imageElement);
    window.addEventListener('resize', updateMetrics);

    return () => {
      observer.disconnect();
      window.removeEventListener('resize', updateMetrics);
    };
  }, [activePage?.id]);

  const processQueue = async () => {
    if (isProcessingRef.current) return;

    const nextPage = pagesRef.current.find((page) => page.status === 'pending');
    if (!nextPage) return;

    isProcessingRef.current = true;

    updatePages((currentPages) =>
      currentPages.map((page) =>
        page.id === nextPage.id
          ? { ...page, status: 'processing', statusMessage: 'Preparing OCR worker...', progress: 0 }
          : page,
      ),
    );

    let worker;
    try {
      worker = await createWorker(OCR_LANGUAGES, OEM.LSTM_ONLY, {
        ...TESSERACT_PATHS,
        logger: (message) => {
          updatePages((currentPages) =>
            currentPages.map((page) => {
              if (page.id !== nextPage.id) return page;
              return {
                ...page,
                statusMessage: message.status ?? page.statusMessage,
                progress:
                  typeof message.progress === 'number'
                    ? Math.round(message.progress * 100)
                    : page.progress,
              };
            }),
          );
        },
      });

      await worker.setParameters({
        // Sparse text finds words anywhere (table cells, columns) instead of forcing the page
        // into one text block, which produced giant boxes spanning several table rows.
        tessedit_pageseg_mode: PSM.SPARSE_TEXT,
        preserve_interword_spaces: '1',
        user_defined_dpi: '300',
      });

      const prepared = await prepareImageForOcr(nextPage.imageUrl);
      const { data } = await worker.recognize(
        prepared.canvas,
        {},
        { text: true, blocks: true, hocr: true, tsv: true },
      );
      const dimensions = {
        naturalWidth: prepared.naturalWidth,
        naturalHeight: prepared.naturalHeight,
      };

      const rawNormalized = normalizeOcrBoxes(data);
      const scaledBoxes = scaleOcrBoxes(rawNormalized.boxes, prepared.scale);
      const isWordLevel = rawNormalized.source.endsWith('word');
      const normalized = {
        source: rawNormalized.source,
        boxes: isWordLevel
          ? sortBoxesInReadingOrder(cleanWordBoxes(scaledBoxes, dimensions.naturalWidth))
          : scaledBoxes,
      };
      const fallbackBoxes = buildApproximateLineBoxes(
        data?.text,
        dimensions.naturalWidth,
        dimensions.naturalHeight,
      );
      const finalBoxes = normalized.boxes.length > 0 ? normalized.boxes : fallbackBoxes;
      const finalSource = normalized.boxes.length > 0 ? normalized.source : 'approx-line';

      updatePages((currentPages) =>
        currentPages.map((page) =>
          page.id === nextPage.id
            ? {
                ...page,
                status: 'done',
                ocrText: data?.text ?? '',
                boxes: finalBoxes,
                boxSource: finalBoxes.length > 0 ? finalSource : normalized.source,
                metrics: dimensions,
                statusMessage:
                  finalBoxes.length > 0
                    ? `${finalBoxes.length} clickable boxes ready (${finalSource}).`
                    : 'Text was read but Tesseract did not produce coordinates.',
                progress: 100,
              }
            : page,
        ),
      );
    } catch (error) {
      console.error(error);
      updatePages((currentPages) =>
        currentPages.map((page) =>
          page.id === nextPage.id
            ? {
                ...page,
                status: 'error',
                statusMessage: `OCR error: ${error?.message ?? 'Unknown error'}`,
              }
            : page,
        ),
      );
    } finally {
      if (worker) await worker.terminate();
      isProcessingRef.current = false;
      processQueue();
    }
  };

  const handleImageUpload = async (event) => {
    const files = Array.from(event.target.files ?? []);
    if (files.length === 0) return;

    event.target.value = '';

    const imageFiles = files.filter((file) => !isPdfFile(file));
    const pdfFiles = files.filter((file) => isPdfFile(file));

    if (imageFiles.length > 0) {
      const newPages = imageFiles.map(createPage);
      updatePages((currentPages) => [...currentPages, ...newPages]);
      setActivePageId((currentId) => currentId ?? newPages[0].id);
      processQueue();
    }

    if (pdfFiles.length > 0) {
      setIsImportingFiles(true);
      try {
        for (const pdfFile of pdfFiles) {
          await importPdfPages(pdfFile, (imagePage) => {
            const newPage = createPage(imagePage);
            updatePages((currentPages) => [...currentPages, newPage]);
            setActivePageId((currentId) => currentId ?? newPage.id);
            processQueue();
          });
        }
      } catch (error) {
        console.error(error);
      } finally {
        setIsImportingFiles(false);
      }
    }
  };

  const handleSwitchPage = (pageId) => {
    if (pageId === activePageId) return;

    setActivePageId(pageId);
    setSelectedText(null);
    setRangeStartIndex(null);
    setSelectedRange(null);
    setLastSelectedIndex(null);
    setTranslatedText('');
    setTranslations({});
    setIsTranslating(false);
  };

  const handleRemovePage = (pageId) => {
    const pageToRemove = pages.find((page) => page.id === pageId);
    if (pageToRemove) URL.revokeObjectURL(pageToRemove.imageUrl);

    const remaining = pages.filter((page) => page.id !== pageId);
    updatePages(remaining);

    if (activePageId === pageId) {
      setActivePageId(remaining.length > 0 ? remaining[0].id : null);
      setSelectedText(null);
      setRangeStartIndex(null);
      setSelectedRange(null);
      setLastSelectedIndex(null);
      setTranslatedText('');
      setTranslations({});
      setIsTranslating(false);
    }
  };

  const translateText = async (text, source = sourceLanguage, target = targetLanguage) => {
    const cleanedText = cleanText(text);
    const requestId = translationRequestRef.current + 1;
    translationRequestRef.current = requestId;

    if (!cleanedText) {
      setTranslatedText('');
      setTranslations({});
      setIsTranslating(false);
      return;
    }

    if (source === target) {
      setTranslatedText('Source and target language must be different.');
      setTranslations({});
      setIsTranslating(false);
      return;
    }

    const cacheKey = getTranslationCacheKey(source, cleanedText);
    const cachedEntry = translationCache[cacheKey] ?? {};
    const targets = TRANSLATION_LANGUAGES
      .map((language) => language.code)
      .filter((languageCode) => languageCode !== source);
    const targetsToFetch = targets.filter((languageCode) => !cachedEntry[languageCode]);

    if (targetsToFetch.length === 0) {
      setTranslations(cachedEntry);
      setTranslatedText(cachedEntry[target]?.text || 'No translation result found.');
      setIsTranslating(false);
      return;
    }

    try {
      setIsTranslating(true);
      setTranslatedText('');
      setTranslations(cachedEntry);

      const results = await Promise.all(
        targetsToFetch.map(async (targetCode) => {
          const entry = await fetchTranslation(cleanedText, source, targetCode, {
            withAlternates: targetCode === target,
          });
          return [targetCode, entry];
        }),
      );

      if (translationRequestRef.current === requestId) {
        const nextTranslations = { ...cachedEntry, ...Object.fromEntries(results) };
        setTranslations(nextTranslations);
        setTranslatedText(nextTranslations[target]?.text || 'No translation result found.');

        // Don't memoize a "no result" placeholder — it's more likely a transient
        // hiccup than a permanent fact about the word, so let the next lookup retry.
        const cacheablePairs = results.filter(([, entry]) => entry.text !== 'No translation result found.');
        if (cacheablePairs.length > 0) {
          setTranslationCache((currentCache) => ({
            ...currentCache,
            [cacheKey]: { ...(currentCache[cacheKey] ?? {}), ...Object.fromEntries(cacheablePairs) },
          }));
        }
      }
    } catch (error) {
      console.error(error);

      if (translationRequestRef.current === requestId) {
        setTranslatedText('An error occurred during translation.');
        setTranslations(cachedEntry);
      }
    } finally {
      if (translationRequestRef.current === requestId) {
        setIsTranslating(false);
      }
    }
  };

  const selectAndTranslate = (text) => {
    const cleanedText = cleanText(text);
    if (!cleanedText) return;

    setSelectedText(cleanedText);
    translateText(cleanedText, sourceLanguage, targetLanguage);
  };

  const handleRetranslate = () => {
    const cleanedText = cleanText(selectedText);
    if (!cleanedText || isTranslating) return;

    setSelectedText(cleanedText);
    translateText(cleanedText, sourceLanguage, targetLanguage);
  };

  // When a page finishes OCR (or another page is opened), zoom in just enough that a typical
  // word is comfortably tappable; tiny table text on a phone is otherwise ~10px tall.
  const activePageIdForZoom = activePage?.id;
  const activePageStatus = activePage?.status;
  useEffect(() => {
    const page = pagesRef.current.find((item) => item.id === activePageIdForZoom);
    const overlay = overlayRef.current;
    if (!page || page.status !== 'done' || !page.boxes.length || !overlay) return;

    const naturalWidth = page.metrics.naturalWidth;
    const containerWidth = overlay.parentElement?.parentElement?.clientWidth ?? 0;
    if (!naturalWidth || !containerWidth) return;

    const baseScale = Math.min(containerWidth, naturalWidth) / naturalWidth;
    const wordHeight = median(page.boxes.map(boxHeight)) * baseScale;
    const levelIndex = ZOOM_LEVELS.findIndex((level) => wordHeight * level >= MIN_TAPPABLE_WORD_PX);
    setZoomIndex(levelIndex === -1 ? ZOOM_LEVELS.length - 1 : levelIndex);
  }, [activePageIdForZoom, activePageStatus]);

  const changeZoom = (step) => {
    setZoomIndex((current) => Math.min(ZOOM_LEVELS.length - 1, Math.max(0, current + step)));
  };

  const handleOverlayTap = (event) => {
    const overlay = overlayRef.current;
    if (!overlay || !activePage || !canDrawBoxes) return;

    const rect = overlay.getBoundingClientRect();
    if (!rect.width || !rect.height) return;

    const { naturalWidth, naturalHeight } = activePage.metrics;
    const pixelsPerScreenPx = naturalWidth / rect.width;
    const x = (event.clientX - rect.left) * pixelsPerScreenPx;
    const y = ((event.clientY - rect.top) / rect.height) * naturalHeight;

    const index = findBoxAtPoint(activePage.boxes, x, y, TAP_TOLERANCE_PX * pixelsPerScreenPx);
    if (index !== null) handleBoxClick(activePage.boxes[index], index);
  };

  const handleBoxClick = (box, index) => {
    if (selectionMode === 'multi') {
      if (!activePage) return;
      setBulkMessage('');
      setMultiSelections((current) => {
        const selected = current[activePage.id] ?? [];
        const next = selected.includes(index)
          ? selected.filter((item) => item !== index)
          : [...selected, index];
        return { ...current, [activePage.id]: next };
      });
      return;
    }

    if (selectionMode === 'word') {
      if (index === lastSelectedIndex) {
        setLastSelectedIndex(null);
        setSelectedText(null);
        setTranslatedText('');
        setTranslations({});
        return;
      }

      setRangeStartIndex(null);
      setSelectedRange(null);
      setLastSelectedIndex(index);
      selectAndTranslate(box.text);
      return;
    }

    if (rangeStartIndex === null || selectedRange) {
      setRangeStartIndex(index);
      setSelectedRange(null);
      setLastSelectedIndex(null);
      setSelectedText(cleanText(box.text));
      setTranslatedText('');
      setTranslations({});
      return;
    }

    const rangeText = buildRangeText(activePage.boxes, rangeStartIndex, index);

    setSelectedRange({ start: rangeStartIndex, end: index });
    setRangeStartIndex(null);
    selectAndTranslate(rangeText);
  };

  const handleSelectionModeChange = (nextMode) => {
    setSelectionMode(nextMode);
    setRangeStartIndex(null);
    setSelectedRange(null);
    setLastSelectedIndex(null);
  };

  const handleClearRangeSelection = () => {
    setRangeStartIndex(null);
    setSelectedRange(null);
    setLastSelectedIndex(null);
    setSelectedText(null);
    setTranslatedText('');
    setTranslations({});
  };

  // Adds cards for [{ original, translated }], skipping exact duplicates.
  // Returns how many were new.
  const addCards = (pairs) => {
    const now = Date.now();
    const isDuplicate = (cards, original, translated) =>
      cards.some(
        (card) =>
          card.originalText.toLowerCase() === original.toLowerCase() &&
          card.translatedText.toLowerCase() === translated.toLowerCase() &&
          card.sourceLanguage === sourceLanguage &&
          card.targetLanguage === targetLanguage,
      );

    const newCards = [];
    pairs.forEach(({ original, translated }, index) => {
      const cleanOriginal = cleanText(original);
      const cleanTranslated = cleanText(translated);
      if (!cleanOriginal || !cleanTranslated) return;
      if (isDuplicate(savedCards, cleanOriginal, cleanTranslated)) return;
      if (isDuplicate(newCards, cleanOriginal, cleanTranslated)) return;

      newCards.push({
        id: `${now}-${index}-${cleanOriginal.toLowerCase()}-${targetLanguage}`,
        originalText: cleanOriginal,
        translatedText: cleanTranslated,
        type: getCardType(cleanOriginal),
        sourceLanguage,
        targetLanguage,
        // Keep the tapped order when sorting by "last added".
        createdAt: new Date(now + index).toISOString(),
        ...createSchedule(),
      });
    });

    if (newCards.length) setSavedCards((currentCards) => [...newCards.reverse(), ...currentCards]);
    return newCards.length;
  };

  const handleSaveCard = () => {
    const original = cleanText(selectedText);
    const translated = cleanText(translatedText);

    if (!original || !translated || isTranslating) return;

    addCards([{ original, translated }]);

    setLastSelectedIndex(null);
    setRangeStartIndex(null);
    setSelectedRange(null);
  };

  const handleRemoveMultiItem = (item) => {
    setMultiSelections((current) => ({
      ...current,
      [item.pageId]: (current[item.pageId] ?? []).filter((index) => !item.indices.includes(index)),
    }));
  };

  const handleSplitMultiItem = (item) => {
    setMultiSplits((current) => ({
      ...current,
      [item.pageId]: [...(current[item.pageId] ?? []), ...item.indices.slice(1)],
    }));
  };

  const handleClearMulti = () => {
    bulkRequestRef.current += 1;
    setMultiSelections({});
    setMultiSplits({});
    setBulkRows(null);
  };

  const handleBulkTranslate = async () => {
    if (!multiItems.length) return;

    const requestId = bulkRequestRef.current + 1;
    bulkRequestRef.current = requestId;
    setBulkMessage('');
    const source = sourceLanguage;
    const target = targetLanguage;
    const rows = multiItems.map((item) => ({
      key: item.key,
      original: item.text,
      translated: '',
      status: 'loading',
    }));
    setBulkRows(rows);

    const updateRow = (key, patch) => {
      if (bulkRequestRef.current !== requestId) return;
      setBulkRows((current) =>
        current ? current.map((row) => (row.key === key ? { ...row, ...patch } : row)) : current,
      );
    };

    // A few at a time: fast, but gentle on the free translation endpoints.
    let next = 0;
    const worker = async () => {
      while (next < rows.length && bulkRequestRef.current === requestId) {
        const row = rows[next];
        next += 1;
        const cacheKey = getTranslationCacheKey(source, row.original);
        const cached = translationCache[cacheKey]?.[target];
        const entry = cached ?? (await fetchTranslation(row.original, source, target));
        const ok = entry.text && entry.text !== NO_TRANSLATION;
        updateRow(row.key, { translated: ok ? entry.text : '', status: ok ? 'done' : 'error' });
        if (ok && !cached) {
          setTranslationCache((current) => ({
            ...current,
            [cacheKey]: { ...(current[cacheKey] ?? {}), [target]: entry },
          }));
        }
      }
    };
    await Promise.all([worker(), worker(), worker()]);
  };

  const canBulkSave = Boolean(
    bulkRows &&
      !bulkRows.some((row) => row.status === 'loading') &&
      bulkRows.some((row) => cleanText(row.translated)),
  );

  const handleBulkSave = () => {
    if (!bulkRows) return;
    const ready = bulkRows.filter((row) => cleanText(row.original) && cleanText(row.translated));
    const added = addCards(ready.map(({ original, translated }) => ({ original, translated })));
    const skipped = ready.length - added;
    setBulkMessage(
      `${added} card${added === 1 ? '' : 's'} added` +
        (skipped ? ` (${skipped} already saved)` : '') +
        (bulkRows.length > ready.length ? ` · ${bulkRows.length - ready.length} without translation skipped` : ''),
    );
    handleClearMulti();
  };

  const toggleTheme = () => {
    setTheme((currentTheme) => (currentTheme === 'dark' ? 'light' : 'dark'));
  };

  const handleDeleteCard = (cardId) => {
    setSavedCards((currentCards) => currentCards.filter((card) => card.id !== cardId));
  };

  const handleStartStudy = (mode = 'due', cards = dueCards) => {
    if (cards.length === 0) return;

    setStudyMode(mode);
    setLastStudyCardIds(cards.map((card) => card.id));
    const shuffledCards = [...cards].sort(() => Math.random() - 0.5);
    const entries = shuffledCards.map((card) => buildStudyEntry(card, studyDirection, savedCards));

    setStudyQueue(entries);
    setStudyIndex(0);
    setSelectedStudyOption(null);
    setIsStudyFlipped(false);
    setStudyStats({ known: 0, unknown: 0, firstTry: 0, total: entries.length, missed: [] });
    setIsStudyOpen(true);
  };

  const handleCloseStudy = () => {
    setIsStudyOpen(false);
    setStudyQueue([]);
    setStudyIndex(0);
    setSelectedStudyOption(null);
  };

  const handleSelectStudyOption = (option) => {
    if (selectedStudyOption !== null) return;
    setSelectedStudyOption(option);
  };

  const handleChangeQuizStyle = (style) => {
    setQuizStyle(style);
    try {
      window.localStorage.setItem(QUIZ_STYLE_STORAGE_KEY, style);
    } catch (error) {
      console.error(error);
    }
  };

  const handleContinueStudy = () => {
    const entry = studyQueue[studyIndex];
    gradeStudyEntry(entry, selectedStudyOption === entry.correctAnswer);
  };

  // Flip mode: ✓ removes the card from this session, ✗ sends it to the back of the queue so
  // it is asked again at the end, until every card is known.
  const handleSelfGrade = (knewIt) => {
    const entry = studyQueue[studyIndex];
    if (entry) gradeStudyEntry(entry, knewIt);
  };

  const gradeStudyEntry = (entry, knewIt) => {
    const seenBefore = studyQueue.slice(0, studyIndex).some((item) => item.cardId === entry.cardId);
    setStudyStats((current) => ({
      ...current,
      known: current.known + (knewIt ? 1 : 0),
      unknown: current.unknown + (knewIt ? 0 : 1),
      firstTry: current.firstTry + (knewIt && !seenBefore ? 1 : 0),
      missed:
        !knewIt && !current.missed.includes(entry.cardId)
          ? [...current.missed, entry.cardId]
          : current.missed,
    }));
    setIsStudyFlipped(false);

    if (studyMode === 'due') {
      setSavedCards((currentCards) =>
        currentCards.map((card) => (card.id === entry.cardId ? gradeCard(card, knewIt) : card)),
      );
    }

    // A wrong answer resets the card's due date to tomorrow (real spacing),
    // but is also re-appended to *this* session's queue so it gets one more
    // pass before the session ends.
    setStudyQueue((currentQueue) => (knewIt ? currentQueue : [...currentQueue, entry]));
    setStudyIndex((currentIndex) => currentIndex + 1);
    setSelectedStudyOption(null);
  };

  return (
    <main style={styles.page}>
      <section style={styles.panel}>
        <div style={styles.header}>
          <div>
            <h1 style={styles.title}>OCR Flashcard</h1>
            <p style={styles.subtitle}>Tap a word or line in the photo.</p>
          </div>

          <div style={styles.headerActions}>
            <button
              type="button"
              onClick={toggleTheme}
              style={styles.themeToggleButton}
              title={theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'}
              aria-label={theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'}
            >
              {theme === 'dark' ? <SunIcon /> : <MoonIcon />}
            </button>

            <label style={styles.fileButton}>
              Add Page(s)
              <input
                type="file"
                accept="image/*,application/pdf"
                multiple
                onChange={handleImageUpload}
                style={styles.fileInput}
              />
            </label>
          </div>
        </div>

        {pages.length > 0 && (
          <div style={styles.pageQueueRow}>
            {pages.map((page, index) => (
              <button
                key={page.id}
                type="button"
                onClick={() => handleSwitchPage(page.id)}
                title={page.name}
                style={{
                  ...styles.pageChip,
                  ...(page.id === activePageId ? styles.pageChipActive : {}),
                }}
              >
                <span>Page {index + 1}</span>
                <span style={styles.pageChipStatus}>
                  {page.status === 'processing'
                    ? `${page.progress}%`
                    : page.status === 'done'
                      ? 'Ready'
                      : page.status === 'error'
                        ? 'Error'
                        : 'Queued'}
                </span>
                <span
                  role="button"
                  tabIndex={0}
                  onClick={(event) => {
                    event.stopPropagation();
                    handleRemovePage(page.id);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault();
                      event.stopPropagation();
                      handleRemovePage(page.id);
                    }
                  }}
                  style={styles.pageChipRemove}
                  aria-label={`Remove page ${index + 1}`}
                >
                  ×
                </span>
              </button>
            ))}
          </div>
        )}

        <div style={styles.statusRow}>
          <span>
            {isImportingFiles
              ? 'Converting PDF pages...'
              : pages.length === 0
                ? 'Upload a photo of a book page.'
                : (activePage?.statusMessage ?? 'Select a page.')}
          </span>
          {activePage?.status === 'processing' && <strong>{activePage.progress}%</strong>}
        </div>

        {activePage?.status === 'processing' && (
          <div style={styles.progressTrack} aria-label="OCR progress">
            <div style={{ ...styles.progressBar, width: `${activePage.progress}%` }} />
          </div>
        )}

        <div style={styles.contentGrid}>
          <div style={styles.imageStage}>
            {!activePage && <div style={styles.placeholder}>No image selected yet.</div>}

            {activePage && (
              <div style={styles.zoomBar}>
                <span style={styles.zoomHint}>
                  {activePage.boxes.length > 0
                    ? 'Kelimeye dokun · küçük yazı için yakınlaştır'
                    : ''}
                </span>
                <div style={styles.zoomControls}>
                  <button
                    type="button"
                    onClick={() => changeZoom(-1)}
                    disabled={zoomIndex === 0}
                    style={styles.zoomButton}
                    aria-label="Uzaklaştır"
                  >
                    −
                  </button>
                  <span style={styles.zoomValue}>{Math.round(ZOOM_LEVELS[zoomIndex] * 100)}%</span>
                  <button
                    type="button"
                    onClick={() => changeZoom(1)}
                    disabled={zoomIndex === ZOOM_LEVELS.length - 1}
                    style={styles.zoomButton}
                    aria-label="Yakınlaştır"
                  >
                    +
                  </button>
                </div>
              </div>
            )}

            {activePage && (
              <div style={styles.imageScroller}>
              <div
                style={{
                  ...styles.imageWrap,
                  ...(ZOOM_LEVELS[zoomIndex] === 1
                    ? {
                        width: activePage.metrics.naturalWidth
                          ? `min(100%, ${activePage.metrics.naturalWidth}px)`
                          : '100%',
                      }
                    : { width: `${ZOOM_LEVELS[zoomIndex] * 100}%`, maxWidth: 'none' }),
                }}
              >
                <img
                  ref={imageRef}
                  src={activePage.imageUrl}
                  alt="Uploaded page for OCR"
                  onLoad={() => {
                    const imageElement = imageRef.current;
                    if (!imageElement) return;

                    const dims = {
                      naturalWidth: imageElement.naturalWidth || 0,
                      naturalHeight: imageElement.naturalHeight || 0,
                    };

                    updatePages((currentPages) =>
                      currentPages.map((page) =>
                        page.id === activePage.id ? { ...page, metrics: dims } : page,
                      ),
                    );
                  }}
                  style={styles.image}
                />

                <div
                  ref={overlayRef}
                  style={styles.overlay}
                  aria-label="Clickable OCR boxes"
                  onClick={handleOverlayTap}
                >
                  {overlayBoxes.map((box) => (
                    <button
                      key={box.id}
                      type="button"
                      title={box.text}
                      aria-label={`Select text: ${box.text}`}
                      onClick={(event) => {
                        // Keyboard activation; pointer taps go through handleOverlayTap.
                        event.stopPropagation();
                        handleBoxClick(box, box.index);
                      }}
                      style={{
                        ...styles.box,
                        ...(box.isHighlighted ? styles.highlightedBox : {}),
                        ...box.style,
                      }}
                    />
                  ))}
                </div>
              </div>
              </div>
            )}
          </div>

          <aside style={styles.sidebar}>
            <div style={styles.resultBlock}>
              <span style={styles.label}>Selected text</span>
              <div style={styles.selectionControls}>
                <button
                  type="button"
                  onClick={() => handleSelectionModeChange('word')}
                  style={{
                    ...styles.selectionButton,
                    ...(selectionMode === 'word' ? styles.activeSelectionButton : {}),
                  }}
                >
                  Word
                </button>
                <button
                  type="button"
                  onClick={() => handleSelectionModeChange('range')}
                  style={{
                    ...styles.selectionButton,
                    ...(selectionMode === 'range' ? styles.activeSelectionButton : {}),
                  }}
                >
                  Sentence/Phrase
                </button>
                <button
                  type="button"
                  onClick={() => handleSelectionModeChange('multi')}
                  style={{
                    ...styles.selectionButton,
                    ...(selectionMode === 'multi' ? styles.activeSelectionButton : {}),
                  }}
                >
                  Multiple
                </button>
              </div>
              {bulkMessage && <div style={styles.bulkMessage}>{bulkMessage}</div>}
              {selectionMode === 'range' && (
                <div style={styles.rangeHelp}>
                  {rangeStartIndex === null
                    ? 'Click the start word, then click the end word.'
                    : 'Now click the end word.'}
                  {(rangeStartIndex !== null || selectedRange) && (
                    <button
                      type="button"
                      onClick={handleClearRangeSelection}
                      style={styles.clearRangeButton}
                    >
                      Clear
                    </button>
                  )}
                </div>
              )}
              {selectionMode === 'multi' && (
                <div style={styles.multiPanel}>
                  {!bulkRows && (
                    <>
                      <span style={styles.selectedHint}>
                        Tap every word you want as a card (on any page). Words tapped next to each
                        other on one line become one phrase. Use “split” to separate them.
                      </span>
                      {multiItems.length > 0 && (
                        <div style={styles.multiChips}>
                          {multiItems.map((item) => (
                            <span key={item.key} style={styles.multiChip}>
                              {item.text}
                              {item.indices.length > 1 && (
                                <button
                                  type="button"
                                  onClick={() => handleSplitMultiItem(item)}
                                  style={styles.multiChipAction}
                                >
                                  split
                                </button>
                              )}
                              <button
                                type="button"
                                onClick={() => handleRemoveMultiItem(item)}
                                style={styles.multiChipAction}
                                aria-label={`Remove ${item.text}`}
                              >
                                ×
                              </button>
                            </span>
                          ))}
                        </div>
                      )}
                      <div style={styles.multiActions}>
                        <button
                          type="button"
                          onClick={handleBulkTranslate}
                          disabled={multiItems.length === 0}
                          style={{
                            ...styles.saveCardButton,
                            ...(multiItems.length === 0 ? styles.disabledButton : {}),
                          }}
                        >
                          {multiItems.length === 0
                            ? 'Translate'
                            : `Translate ${multiItems.length} ${multiItems.length === 1 ? 'item' : 'items'}`}
                        </button>
                        {multiItems.length > 0 && (
                          <button type="button" onClick={handleClearMulti} style={styles.clearRangeButton}>
                            Clear
                          </button>
                        )}
                      </div>
                    </>
                  )}

                  {bulkRows && (
                    <>
                      <span style={styles.selectedHint}>
                        {getLanguageLabel(sourceLanguage)} → {getLanguageLabel(targetLanguage)}: check
                        the translations, fix any you like, then add them all.
                      </span>
                      <div style={styles.bulkList}>
                        {bulkRows.map((row) => (
                          <div key={row.key} style={styles.bulkRow}>
                            <input
                              value={row.original}
                              onChange={(event) =>
                                setBulkRows((current) =>
                                  current.map((item) =>
                                    item.key === row.key ? { ...item, original: event.target.value } : item,
                                  ),
                                )
                              }
                              style={styles.bulkInput}
                              aria-label="Original"
                            />
                            <input
                              value={row.translated}
                              placeholder={row.status === 'loading' ? 'Translating…' : 'No translation, type one'}
                              onChange={(event) =>
                                setBulkRows((current) =>
                                  current.map((item) =>
                                    item.key === row.key
                                      ? { ...item, translated: event.target.value, status: 'done' }
                                      : item,
                                  ),
                                )
                              }
                              style={styles.bulkInput}
                              aria-label="Translation"
                            />
                            <button
                              type="button"
                              onClick={() =>
                                setBulkRows((current) => current.filter((item) => item.key !== row.key))
                              }
                              style={styles.multiChipAction}
                              aria-label={`Remove ${row.original}`}
                            >
                              ×
                            </button>
                          </div>
                        ))}
                      </div>
                      <div style={styles.multiActions}>
                        <button
                          type="button"
                          onClick={handleBulkSave}
                          disabled={!canBulkSave}
                          style={{
                            ...styles.saveCardButton,
                            ...(!canBulkSave ? styles.disabledButton : {}),
                          }}
                        >
                          {bulkRows.some((row) => row.status === 'loading')
                            ? 'Translating…'
                            : `Add ${bulkRows.filter((row) => cleanText(row.translated)).length} cards`}
                        </button>
                        <button type="button" onClick={() => setBulkRows(null)} style={styles.clearRangeButton}>
                          Back
                        </button>
                      </div>
                    </>
                  )}
                </div>
              )}
              {selectionMode !== 'multi' && (
              <>
              <textarea
                value={selectedText ?? ''}
                onChange={(event) => setSelectedText(event.target.value)}
                placeholder="..."
                rows={2}
                style={styles.selectedInput}
              />
              <div style={styles.selectedFooter}>
                <span style={styles.selectedHint}>
                  Edit the text above if OCR got it wrong, then retranslate.
                </span>
                <button
                  type="button"
                  onClick={handleRetranslate}
                  disabled={!selectedText || isTranslating}
                  style={{
                    ...styles.retranslateButton,
                    ...(!selectedText || isTranslating ? styles.disabledButton : {}),
                  }}
                >
                  Retranslate
                </button>
              </div>
              </>
              )}
            </div>

            <div style={styles.translationBlock}>
              <span style={styles.label}>Translation result</span>
              <div style={styles.languageControls}>
                <label style={styles.languageControl}>
                  <span style={styles.languageLabel}>Text language</span>
                  <select
                    value={sourceLanguage}
                    onChange={(event) => setSourceLanguage(event.target.value)}
                    style={styles.select}
                  >
                    {TRANSLATION_LANGUAGES.map((language) => (
                      <option key={language.code} value={language.code}>
                        {language.label}
                      </option>
                    ))}
                  </select>
                </label>

                <label style={styles.languageControl}>
                  <span style={styles.languageLabel}>Target</span>
                  <select
                    value={targetLanguage}
                    onChange={(event) => setTargetLanguage(event.target.value)}
                    style={styles.select}
                  >
                    {targetLanguageOptions.map((language) => (
                      <option key={language.code} value={language.code}>
                        {language.label}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              {selectionMode !== 'multi' && (
              <>
              <textarea
                value={translatedText}
                onChange={(event) => setTranslatedText(event.target.value)}
                placeholder={
                  isTranslating
                    ? 'Translating...'
                    : 'The translation will appear here once a word is selected.'
                }
                disabled={isTranslating}
                rows={2}
                style={{
                  ...styles.translationInput,
                  ...(isTranslating ? styles.disabledButton : {}),
                }}
              />
              {!isTranslating &&
                translations[targetLanguage]?.confidence !== null &&
                translations[targetLanguage]?.confidence !== undefined &&
                translations[targetLanguage].confidence < 0.3 && (
                  <span style={styles.confidenceBadge}>
                    Machine translation — please verify
                  </span>
                )}
              {!isTranslating && translations[targetLanguage]?.alternates?.length > 0 && (
                <div style={styles.alternatesRow}>
                  <span style={styles.alternatesLabel}>Other matches:</span>
                  {translations[targetLanguage].alternates.map((alternate) => (
                    <button
                      key={alternate}
                      type="button"
                      onClick={() => setTranslatedText(alternate)}
                      style={styles.alternateChip}
                    >
                      {alternate}
                    </button>
                  ))}
                </div>
              )}
              <button
                type="button"
                onClick={handleSaveCard}
                disabled={!selectedText || !translatedText || isTranslating}
                style={{
                  ...styles.saveCardButton,
                  ...(!selectedText || !translatedText || isTranslating
                    ? styles.disabledButton
                    : {}),
                }}
              >
                Add to Card
              </button>
              <div style={styles.translationList}>
                {targetLanguageOptions.map((language) => (
                  <div key={language.code} style={styles.translationItem}>
                    <span style={styles.translationItemLabel}>{language.label}</span>
                    <span style={styles.translationItemText}>
                      {isTranslating
                        ? 'Waiting...'
                        : translations[language.code]?.text || '-'}
                    </span>
                  </div>
                ))}
              </div>
              </>
              )}
            </div>

            <div style={styles.resultBlock}>
              <span style={styles.label}>Box source</span>
              <strong style={styles.value}>{activePage?.boxSource ?? 'Waiting'}</strong>
            </div>

            <div style={styles.resultBlock}>
              <span style={styles.label}>Box count</span>
              <strong style={styles.value}>{activePage?.boxes.length ?? 0}</strong>
            </div>

            <div style={styles.textBlock}>
              <span style={styles.label}>Recognized text</span>
              <p style={styles.ocrText}>{activePage?.ocrText || 'The OCR result will appear here.'}</p>
            </div>
          </aside>
        </div>

        <section style={styles.savedSection}>
          <div style={styles.savedHeader}>
            <div>
              <h2 style={styles.savedTitle}>My Saved Cards</h2>
              <p style={styles.savedSubtitle}>
                Words and sentences/phrases are listed separately; click a card to see the answer.
              </p>
            </div>
            <div style={styles.savedStats}>
              <strong style={styles.savedCount}>{wordCards.length} words</strong>
              <strong style={styles.savedCount}>{sentenceCards.length} sentences</strong>
              <strong style={styles.savedCount}>{dueCards.length} due for review</strong>
              <select
                value={studyDirection}
                onChange={(event) => setStudyDirection(event.target.value)}
                style={styles.studyDirectionSelect}
                aria-label="Quiz direction"
              >
                <option value="original-to-translated">Quiz: Original → Translation</option>
                <option value="translated-to-original">Quiz: Translation → Original</option>
                <option value="mixed">Quiz: Mixed</option>
              </select>
              <select
                value={quizStyle}
                onChange={(event) => handleChangeQuizStyle(event.target.value)}
                style={styles.studyDirectionSelect}
                aria-label="Quiz style"
              >
                <option value="flip">Style: Flip cards ✓ / ✗</option>
                <option value="choice">Style: Multiple choice</option>
              </select>
              <button
                type="button"
                onClick={() => handleStartStudy('due', dueCards)}
                disabled={dueCards.length === 0}
                title="Spaced repetition: only cards due today; answers update their schedule."
                style={{
                  ...styles.studyStartButton,
                  ...(dueCards.length === 0 ? styles.disabledButton : {}),
                }}
              >
                Review due ({dueCards.length})
              </button>
              <select
                value={practiceScope}
                onChange={(event) => setPracticeScope(event.target.value)}
                style={styles.studyDirectionSelect}
                aria-label="Practice which cards"
              >
                <option value="all">All cards ({savedCards.length})</option>
                <option value="word">Words ({wordCards.length})</option>
                <option value="sentence">Sentences ({sentenceCards.length})</option>
                <option value="recent">Last added (20)</option>
              </select>
              <button
                type="button"
                onClick={() => handleStartStudy('practice', practiceCards)}
                disabled={practiceCards.length === 0}
                title="Practice any time; does not change review dates."
                style={{
                  ...styles.studyStartButton,
                  ...(practiceCards.length === 0 ? styles.disabledButton : {}),
                }}
              >
                Practice ({practiceCards.length})
              </button>
            </div>
          </div>

          {savedCards.length === 0 ? (
            <div style={styles.emptyCards}>
              No saved cards yet. Select a word and add its translation to a card.
            </div>
          ) : (
            <div style={styles.cardSections}>
              <section style={styles.cardGroup}>
                <div style={styles.cardGroupHeader}>
                  <h3 style={styles.cardGroupTitle}>Words</h3>
                  <span style={styles.cardGroupCount}>{wordCards.length}</span>
                </div>

                {wordCards.length === 0 ? (
                  <div style={styles.emptyCategory}>No word cards yet.</div>
                ) : (
                  <div style={styles.cardsGrid}>
                    {wordCards.map((card) => (
                      <Flashcard key={card.id} card={card} onDelete={handleDeleteCard} styles={styles} />
                    ))}
                  </div>
                )}
              </section>

              <section style={styles.cardGroup}>
                <div style={styles.cardGroupHeader}>
                  <h3 style={styles.cardGroupTitle}>Sentences & Phrases</h3>
                  <span style={styles.cardGroupCount}>{sentenceCards.length}</span>
                </div>

                {sentenceCards.length === 0 ? (
                  <div style={styles.emptyCategory}>No sentence or phrase cards yet.</div>
                ) : (
                  <div style={{ ...styles.cardsGrid, ...styles.sentenceCardsGrid }}>
                    {sentenceCards.map((card) => (
                      <Flashcard key={card.id} card={card} onDelete={handleDeleteCard} styles={styles} />
                    ))}
                  </div>
                )}
              </section>
            </div>
          )}
        </section>
      </section>

      {isStudyOpen && (
        <div style={styles.studyOverlay} role="dialog" aria-modal="true" aria-label="Study session">
          <div style={styles.studyModal}>
            {currentStudyEntry ? (
              <>
                <div style={styles.studyHeader}>
                  <span style={styles.studyProgress}>
                    {studyIndex + 1} / {studyQueue.length}
                    {studyStats.unknown > 0 && (
                      <span style={styles.studyRepeatNote}> · missed cards come back at the end</span>
                    )}
                  </span>
                  <button
                    type="button"
                    onClick={handleCloseStudy}
                    style={styles.studyCloseButton}
                    aria-label="Close study session"
                  >
                    ×
                  </button>
                </div>

                {quizStyle === 'flip' ? (
                  <>
                    <div
                      style={styles.studyFlipPerspective}
                      onClick={() => setIsStudyFlipped((current) => !current)}
                      role="button"
                      tabIndex={0}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter' || event.key === ' ') {
                          event.preventDefault();
                          setIsStudyFlipped((current) => !current);
                        }
                      }}
                      aria-label={isStudyFlipped ? 'Show the front' : 'Flip to see the answer'}
                    >
                      <div
                        style={{
                          ...styles.flashcardInner,
                          transform: isStudyFlipped ? 'rotateY(180deg)' : 'rotateY(0deg)',
                        }}
                      >
                        <div style={{ ...styles.flashcardFace, ...styles.flashcardFront }}>
                          <span style={styles.cardLanguage}>
                            {getLanguageLabel(currentStudyEntry.promptLanguage)}
                          </span>
                          <strong style={styles.studyFlipText}>{currentStudyEntry.promptText}</strong>
                          <span style={styles.cardHint}>Tap to flip</span>
                        </div>
                        <div style={{ ...styles.flashcardFace, ...styles.flashcardBack }}>
                          <span style={styles.cardLanguage}>
                            {getLanguageLabel(currentStudyEntry.answerLanguage)}
                          </span>
                          <strong style={styles.studyFlipText}>{currentStudyEntry.correctAnswer}</strong>
                          <span style={styles.cardHint}>{currentStudyEntry.promptText}</span>
                        </div>
                      </div>
                    </div>

                    <span style={styles.studyFlipHint}>Did you know it?</span>
                    <div style={styles.selfGradeRow}>
                      <button
                        type="button"
                        onClick={() => handleSelfGrade(true)}
                        style={{ ...styles.selfGradeButton, ...styles.selfGradeKnown }}
                        aria-label="I knew it"
                      >
                        <span style={styles.selfGradeIcon}>✓</span>
                        I knew it
                      </button>
                      <button
                        type="button"
                        onClick={() => handleSelfGrade(false)}
                        style={{ ...styles.selfGradeButton, ...styles.selfGradeUnknown }}
                        aria-label="I didn't know it"
                      >
                        <span style={styles.selfGradeIcon}>✗</span>
                        Didn't know
                      </button>
                    </div>
                  </>
                ) : (
                <>
                <div style={styles.studyCardBody}>
                  <span style={styles.cardLanguage}>
                    {currentStudyEntry.cardType === 'sentence' ? 'Sentence/Phrase' : 'Word'} -{' '}
                    {getLanguageLabel(currentStudyEntry.promptLanguage)}
                  </span>
                  <strong style={styles.studyCardText}>{currentStudyEntry.promptText}</strong>
                  <span style={styles.cardHint}>
                    Choose the correct {getLanguageLabel(currentStudyEntry.answerLanguage)} answer
                  </span>
                </div>

                <div style={styles.studyOptionsGrid}>
                  {currentStudyEntry.options.map((option) => {
                    const isSelected = selectedStudyOption === option;
                    const isCorrectOption = option === currentStudyEntry.correctAnswer;
                    const showResult = selectedStudyOption !== null;

                    return (
                      <button
                        key={option}
                        type="button"
                        onClick={() => handleSelectStudyOption(option)}
                        disabled={showResult}
                        style={{
                          ...styles.studyOptionButton,
                          ...(showResult && isCorrectOption ? styles.studyOptionCorrect : {}),
                          ...(showResult && isSelected && !isCorrectOption
                            ? styles.studyOptionWrong
                            : {}),
                        }}
                      >
                        {option}
                      </button>
                    );
                  })}
                </div>

                {selectedStudyOption !== null && (
                  <button
                    type="button"
                    onClick={handleContinueStudy}
                    style={styles.studyContinueButton}
                  >
                    {studyIndex + 1 < studyQueue.length ? 'Next' : 'Finish'}
                  </button>
                )}
                </>
                )}
              </>
            ) : (
              <>
                <p style={styles.studyDoneScore}>
                  {studyStats.firstTry} / {studyStats.total} known on the first try
                </p>
                {studyStats.missed.length > 0 && (
                  <button
                    type="button"
                    onClick={() =>
                      handleStartStudy(
                        'practice',
                        savedCards.filter((card) => studyStats.missed.includes(card.id)),
                      )
                    }
                    style={{ ...styles.studyContinueButton, ...styles.selfGradeUnknown }}
                  >
                    Practice the {studyStats.missed.length} I missed
                  </button>
                )}
                <p style={styles.studyDoneText}>
                  {studyMode === 'practice'
                    ? 'Practice finished! You can go again with the same cards.'
                    : 'Review finished! These cards will come back on their review dates — you can still practice them any time.'}
                </p>
                <button
                  type="button"
                  onClick={() =>
                    handleStartStudy(
                      'practice',
                      savedCards.filter((card) => lastStudyCardIds.includes(card.id)),
                    )
                  }
                  style={styles.studyContinueButton}
                >
                  Practice these cards again
                </button>
                <button type="button" onClick={handleCloseStudy} style={styles.studyCloseWideButton}>
                  Close
                </button>
              </>
            )}
          </div>
        </div>
      )}
    </main>
  );
}

function createStyles(c) {
  return {
    page: {
      minHeight: '100vh',
      margin: 0,
      padding: 24,
      boxSizing: 'border-box',
      overflowX: 'hidden',
      background: c.pageBg,
      color: c.text,
      fontFamily:
        'Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
      transition: 'background 180ms ease, color 180ms ease',
    },
    panel: {
      width: 'min(1180px, 100%)',
      margin: '0 auto',
    },
    header: {
      display: 'flex',
      flexWrap: 'wrap',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 16,
      marginBottom: 18,
    },
    headerActions: {
      display: 'flex',
      flexWrap: 'wrap',
      alignItems: 'center',
      gap: 10,
    },
    themeToggleButton: {
      display: 'inline-flex',
      alignItems: 'center',
      justifyContent: 'center',
      width: 42,
      height: 42,
      border: `1px solid ${c.border}`,
      borderRadius: 8,
      background: c.surface,
      color: c.text,
      cursor: 'pointer',
    },
    title: {
      margin: 0,
      fontSize: 28,
      lineHeight: 1.15,
    },
    subtitle: {
      margin: '6px 0 0',
      color: c.textMuted,
      fontSize: 15,
    },
    fileButton: {
      display: 'inline-flex',
      alignItems: 'center',
      justifyContent: 'center',
      minHeight: 42,
      padding: '0 16px',
      borderRadius: 8,
      background: c.accent,
      color: c.accentText,
      fontWeight: 700,
      cursor: 'pointer',
    },
    fileInput: {
      display: 'none',
    },
    pageQueueRow: {
      display: 'flex',
      flexWrap: 'wrap',
      gap: 8,
      marginBottom: 14,
    },
    pageChip: {
      display: 'inline-flex',
      alignItems: 'center',
      gap: 8,
      minHeight: 32,
      padding: '0 10px',
      border: `1px solid ${c.border}`,
      borderRadius: 999,
      background: c.surface,
      color: c.textSecondary,
      fontSize: 12,
      fontWeight: 700,
      cursor: 'pointer',
    },
    pageChipActive: {
      border: `1px solid ${c.accent}`,
      background: c.accentTint,
      color: c.accent,
    },
    pageChipStatus: {
      color: c.textMuted,
      fontSize: 11,
      fontWeight: 800,
      textTransform: 'uppercase',
    },
    pageChipRemove: {
      display: 'inline-grid',
      width: 16,
      height: 16,
      placeItems: 'center',
      borderRadius: 999,
      color: c.textMuted,
      fontSize: 13,
      lineHeight: 1,
      cursor: 'pointer',
    },
    statusRow: {
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 12,
      minHeight: 28,
      color: c.textSecondary,
      fontSize: 14,
    },
    progressTrack: {
      height: 8,
      margin: '8px 0 18px',
      overflow: 'hidden',
      borderRadius: 999,
      background: c.trackBg,
    },
    progressBar: {
      height: '100%',
      background: c.accent,
      transition: 'width 180ms ease',
    },
    contentGrid: {
      display: 'grid',
      gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 420px), 1fr))',
      gap: 20,
      alignItems: 'start',
    },
    imageStage: {
      minHeight: 360,
      padding: 14,
      border: `1px solid ${c.border}`,
      borderRadius: 8,
      background: c.surface,
      overflow: 'hidden',
    },
    placeholder: {
      display: 'grid',
      minHeight: 330,
      placeItems: 'center',
      color: c.textMuted,
      border: `1px dashed ${c.placeholderBorder}`,
      borderRadius: 8,
    },
    imageWrap: {
      position: 'relative',
      display: 'block',
      maxWidth: '100%',
      lineHeight: 0,
      margin: '0 auto',
    },
    image: {
      display: 'block',
      width: '100%',
      height: 'auto',
      userSelect: 'none',
    },
    zoomBar: {
      display: 'flex',
      flexWrap: 'wrap',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 8,
      marginBottom: 10,
    },
    zoomHint: {
      fontSize: 13,
      color: c.textMuted,
    },
    zoomControls: {
      display: 'flex',
      alignItems: 'center',
      gap: 6,
    },
    zoomButton: {
      width: 36,
      height: 36,
      border: `1px solid ${c.borderStrong}`,
      borderRadius: 999,
      background: c.surface,
      color: c.text,
      fontSize: 20,
      lineHeight: 1,
      cursor: 'pointer',
      touchAction: 'manipulation',
    },
    zoomValue: {
      minWidth: 48,
      textAlign: 'center',
      fontSize: 14,
      fontVariantNumeric: 'tabular-nums',
    },
    imageScroller: {
      overflow: 'auto',
      maxHeight: '75vh',
      WebkitOverflowScrolling: 'touch',
    },
    overlay: {
      position: 'absolute',
      inset: 0,
      cursor: 'pointer',
      touchAction: 'manipulation',
    },
    box: {
      position: 'absolute',
      minWidth: 4,
      minHeight: 4,
      padding: 0,
      border: `1px solid ${c.boxOutline}`,
      borderRadius: 2,
      background: 'transparent',
      pointerEvents: 'none',
      boxSizing: 'border-box',
    },
    highlightedBox: {
      border: `2px solid ${c.accent}`,
      background: c.rangeSelectedBg,
    },
    sidebar: {
      display: 'grid',
      gap: 12,
    },
    resultBlock: {
      padding: 14,
      border: `1px solid ${c.border}`,
      borderRadius: 8,
      background: c.surface,
    },
    textBlock: {
      padding: 14,
      border: `1px solid ${c.border}`,
      borderRadius: 8,
      background: c.surface,
    },
    translationBlock: {
      padding: 14,
      border: `1px solid ${c.successBorder}`,
      borderRadius: 8,
      background: c.successTint,
    },
    languageControls: {
      display: 'grid',
      gridTemplateColumns: '1fr 1fr',
      gap: 8,
      marginBottom: 12,
    },
    languageControl: {
      display: 'grid',
      gap: 5,
    },
    languageLabel: {
      color: c.successMutedText,
      fontSize: 11,
      fontWeight: 700,
      textTransform: 'uppercase',
    },
    select: {
      width: '100%',
      minHeight: 36,
      padding: '0 8px',
      border: `1px solid ${c.inputBorder}`,
      borderRadius: 6,
      background: c.surface,
      color: c.text,
      fontSize: 14,
    },
    label: {
      display: 'block',
      marginBottom: 8,
      color: c.textMuted,
      fontSize: 12,
      fontWeight: 700,
      textTransform: 'uppercase',
    },
    selectedInput: {
      display: 'block',
      width: '100%',
      minHeight: 56,
      padding: '8px 10px',
      border: `1px solid ${c.borderStrong}`,
      borderRadius: 6,
      background: c.surface,
      color: c.text,
      fontSize: 20,
      lineHeight: 1.25,
      fontFamily: 'inherit',
      resize: 'vertical',
      boxSizing: 'border-box',
    },
    selectedFooter: {
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 10,
      marginTop: 8,
    },
    selectedHint: {
      color: c.textMuted,
      fontSize: 11,
      lineHeight: 1.3,
    },
    retranslateButton: {
      flex: '0 0 auto',
      minHeight: 28,
      padding: '0 12px',
      border: `1px solid ${c.borderStrong}`,
      borderRadius: 6,
      background: c.surface,
      color: c.textSecondary,
      fontSize: 12,
      fontWeight: 800,
      cursor: 'pointer',
    },
    selectionControls: {
      display: 'grid',
      gridTemplateColumns: '1fr 1fr',
      gap: 8,
      marginBottom: 10,
    },
    selectionButton: {
      minHeight: 34,
      border: `1px solid ${c.borderStrong}`,
      borderRadius: 7,
      background: c.surface,
      color: c.textSecondary,
      fontSize: 13,
      fontWeight: 800,
      cursor: 'pointer',
    },
    activeSelectionButton: {
      border: `1px solid ${c.accent}`,
      background: c.accent,
      color: c.accentText,
    },
    rangeHelp: {
      display: 'grid',
      gap: 8,
      marginBottom: 10,
      padding: 9,
      borderRadius: 7,
      background: c.accentTint,
      color: c.textSecondary,
      fontSize: 12,
      lineHeight: 1.35,
    },
    bulkMessage: {
      marginTop: 10,
      padding: '8px 10px',
      borderRadius: 8,
      background: c.successTint,
      border: `1px solid ${c.successBorder}`,
      color: c.success,
      fontSize: 14,
    },
    multiPanel: {
      display: 'grid',
      gap: 10,
      marginTop: 10,
    },
    multiChips: {
      display: 'flex',
      flexWrap: 'wrap',
      gap: 6,
    },
    multiChip: {
      display: 'inline-flex',
      alignItems: 'center',
      gap: 4,
      maxWidth: '100%',
      padding: '4px 4px 4px 10px',
      borderRadius: 999,
      background: c.accentSoft,
      border: `1px solid ${c.boxOutline}`,
      color: c.text,
      fontSize: 14,
      overflowWrap: 'anywhere',
    },
    multiChipAction: {
      minWidth: 28,
      height: 28,
      padding: '0 6px',
      border: 'none',
      borderRadius: 999,
      background: 'transparent',
      color: c.textMuted,
      fontSize: 13,
      cursor: 'pointer',
      flexShrink: 0,
    },
    multiActions: {
      display: 'flex',
      flexWrap: 'wrap',
      alignItems: 'center',
      gap: 8,
    },
    bulkList: {
      display: 'grid',
      gap: 6,
      maxHeight: '50vh',
      overflowY: 'auto',
    },
    bulkRow: {
      display: 'grid',
      gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr) auto',
      gap: 6,
      alignItems: 'center',
    },
    bulkInput: {
      minWidth: 0,
      minHeight: 36,
      padding: '0 8px',
      border: `1px solid ${c.borderStrong}`,
      borderRadius: 6,
      background: c.surface,
      color: c.text,
      fontSize: 14,
    },
    clearRangeButton: {
      justifySelf: 'start',
      minHeight: 28,
      padding: '0 10px',
      border: `1px solid ${c.borderStrong}`,
      borderRadius: 6,
      background: c.surface,
      color: c.textSecondary,
      fontSize: 12,
      fontWeight: 800,
      cursor: 'pointer',
    },
    value: {
      display: 'block',
      fontSize: 18,
    },
    translationInput: {
      display: 'block',
      width: '100%',
      minHeight: 52,
      padding: '8px 10px',
      border: `1px solid ${c.successBorder}`,
      borderRadius: 6,
      background: c.surface,
      color: c.success,
      fontSize: 20,
      lineHeight: 1.25,
      fontFamily: 'inherit',
      fontWeight: 700,
      resize: 'vertical',
      boxSizing: 'border-box',
    },
    confidenceBadge: {
      display: 'inline-block',
      marginTop: 8,
      padding: '4px 9px',
      border: `1px solid ${c.warningBorder}`,
      borderRadius: 999,
      background: c.warningTint,
      color: c.warningText,
      fontSize: 11,
      fontWeight: 800,
    },
    alternatesRow: {
      display: 'flex',
      flexWrap: 'wrap',
      alignItems: 'center',
      gap: 6,
      marginTop: 8,
    },
    alternatesLabel: {
      color: c.textMuted,
      fontSize: 11,
      fontWeight: 700,
      textTransform: 'uppercase',
    },
    alternateChip: {
      minHeight: 26,
      padding: '0 10px',
      border: `1px solid ${c.successBorder}`,
      borderRadius: 999,
      background: c.surface,
      color: c.success,
      fontSize: 12,
      fontWeight: 700,
      cursor: 'pointer',
    },
    saveCardButton: {
      width: '100%',
      minHeight: 40,
      marginTop: 12,
      border: 0,
      borderRadius: 8,
      background: c.success,
      color: c.successText,
      fontSize: 14,
      fontWeight: 800,
      cursor: 'pointer',
    },
    disabledButton: {
      opacity: 0.48,
      cursor: 'not-allowed',
    },
    translationList: {
      display: 'grid',
      gap: 8,
      marginTop: 12,
    },
    translationItem: {
      display: 'grid',
      gap: 3,
      padding: 9,
      border: `1px solid ${c.successBorder}`,
      borderRadius: 6,
      background: c.surface,
    },
    translationItemLabel: {
      color: c.successMutedText,
      fontSize: 11,
      fontWeight: 700,
      textTransform: 'uppercase',
    },
    translationItemText: {
      color: c.successTextStrong,
      fontSize: 14,
      lineHeight: 1.35,
      overflowWrap: 'anywhere',
    },
    ocrText: {
      maxHeight: 280,
      margin: 0,
      overflow: 'auto',
      whiteSpace: 'pre-wrap',
      color: c.textSecondary,
      lineHeight: 1.5,
    },
    savedSection: {
      marginTop: 22,
      padding: 16,
      border: `1px solid ${c.border}`,
      borderRadius: 8,
      background: c.surface,
    },
    savedHeader: {
      display: 'flex',
      flexWrap: 'wrap',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 12,
      marginBottom: 14,
    },
    savedTitle: {
      margin: 0,
      fontSize: 22,
      lineHeight: 1.2,
    },
    savedSubtitle: {
      margin: '5px 0 0',
      color: c.textMuted,
      fontSize: 14,
    },
    savedCount: {
      flex: '0 0 auto',
      padding: '7px 10px',
      borderRadius: 999,
      background: c.accentTintStrong,
      color: c.textSecondary,
      fontSize: 13,
    },
    savedStats: {
      display: 'flex',
      flexWrap: 'wrap',
      justifyContent: 'flex-end',
      gap: 8,
      minWidth: 0,
      maxWidth: '100%',
    },
    emptyCards: {
      display: 'grid',
      minHeight: 118,
      placeItems: 'center',
      border: `1px dashed ${c.placeholderBorder}`,
      borderRadius: 8,
      color: c.textMuted,
      textAlign: 'center',
    },
    cardSections: {
      display: 'grid',
      gap: 18,
    },
    cardGroup: {
      display: 'grid',
      gap: 10,
    },
    cardGroupHeader: {
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 10,
      paddingBottom: 8,
      borderBottom: `1px solid ${c.dividerSoft}`,
    },
    cardGroupTitle: {
      margin: 0,
      fontSize: 17,
      lineHeight: 1.25,
    },
    cardGroupCount: {
      display: 'inline-grid',
      minWidth: 28,
      height: 28,
      placeItems: 'center',
      borderRadius: 999,
      background: c.successTint,
      color: c.success,
      fontSize: 13,
      fontWeight: 800,
    },
    emptyCategory: {
      display: 'grid',
      minHeight: 86,
      placeItems: 'center',
      border: `1px dashed ${c.emptyBorder}`,
      borderRadius: 8,
      color: c.textMuted,
      textAlign: 'center',
    },
    cardsGrid: {
      display: 'grid',
      gridTemplateColumns: 'repeat(auto-fill, minmax(190px, 1fr))',
      gap: 14,
    },
    sentenceCardsGrid: {
      gridTemplateColumns: 'repeat(auto-fill, minmax(280px, 1fr))',
    },
    cardPerspective: {
      height: 190,
      perspective: 1000,
      cursor: 'pointer',
      outline: 'none',
    },
    sentenceCardPerspective: {
      height: 228,
    },
    flashcardInner: {
      position: 'relative',
      width: '100%',
      height: '100%',
      transition: 'transform 420ms ease',
      transformStyle: 'preserve-3d',
    },
    flashcardFace: {
      position: 'absolute',
      inset: 0,
      display: 'grid',
      gridTemplateRows: 'auto 1fr auto',
      alignItems: 'center',
      padding: 14,
      borderRadius: 8,
      backfaceVisibility: 'hidden',
      boxShadow: `0 10px 24px ${c.shadow}`,
      overflow: 'hidden',
    },
    flashcardFront: {
      border: `1px solid ${c.borderStrong}`,
      background: c.flashcardFrontBg,
    },
    flashcardBack: {
      border: `1px solid ${c.successBorder}`,
      background: c.successTint,
      transform: 'rotateY(180deg)',
    },
    deleteCardButton: {
      position: 'absolute',
      top: 8,
      right: 8,
      display: 'grid',
      width: 26,
      height: 26,
      placeItems: 'center',
      border: `1px solid ${c.deleteBorder}`,
      borderRadius: 999,
      background: c.surface,
      color: c.textMuted,
      fontSize: 14,
      fontWeight: 900,
      lineHeight: 1,
      cursor: 'pointer',
      zIndex: 2,
    },
    cardLanguage: {
      justifySelf: 'start',
      padding: '4px 8px',
      borderRadius: 999,
      background: c.accentSoft,
      color: c.accent,
      fontSize: 11,
      fontWeight: 800,
      textTransform: 'uppercase',
    },
    cardMainText: {
      display: 'block',
      width: '100%',
      padding: '12px 4px',
      color: c.text,
      fontSize: 24,
      lineHeight: 1.15,
      textAlign: 'center',
      overflowWrap: 'anywhere',
    },
    sentenceCardText: {
      fontSize: 18,
      lineHeight: 1.35,
    },
    cardHint: {
      color: c.textMuted,
      fontSize: 12,
      textAlign: 'center',
    },
    cardScheduleInfo: {
      color: c.textMuted,
      fontSize: 11,
      textAlign: 'center',
    },
    studyStartButton: {
      display: 'inline-flex',
      alignItems: 'center',
      justifyContent: 'center',
      minHeight: 34,
      padding: '0 14px',
      border: 0,
      borderRadius: 999,
      background: c.accent,
      color: c.accentText,
      fontSize: 13,
      fontWeight: 800,
      cursor: 'pointer',
    },
    studyDirectionSelect: {
      minHeight: 34,
      maxWidth: '100%',
      padding: '0 8px',
      border: `1px solid ${c.borderStrong}`,
      borderRadius: 999,
      background: c.surface,
      color: c.textSecondary,
      fontSize: 12,
      fontWeight: 700,
    },
    studyOverlay: {
      position: 'fixed',
      inset: 0,
      display: 'grid',
      placeItems: 'center',
      padding: 20,
      background: 'rgba(0, 0, 0, 0.55)',
      zIndex: 100,
    },
    studyModal: {
      width: 'min(420px, 100%)',
      display: 'grid',
      gap: 16,
      padding: 22,
      border: `1px solid ${c.border}`,
      borderRadius: 12,
      background: c.surface,
      boxShadow: `0 20px 45px ${c.shadow}`,
    },
    studyHeader: {
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'space-between',
    },
    studyProgress: {
      color: c.textMuted,
      fontSize: 13,
      fontWeight: 700,
    },
    studyCloseButton: {
      display: 'grid',
      width: 28,
      height: 28,
      placeItems: 'center',
      border: `1px solid ${c.border}`,
      borderRadius: 999,
      background: c.surface,
      color: c.textMuted,
      fontSize: 18,
      lineHeight: 1,
      cursor: 'pointer',
    },
    studyCardBody: {
      display: 'grid',
      gridTemplateRows: 'auto 1fr auto',
      gap: 10,
      minHeight: 160,
      alignItems: 'center',
      padding: 18,
      border: `1px solid ${c.borderStrong}`,
      borderRadius: 10,
      background: c.flashcardFrontBg,
      textAlign: 'center',
    },
    studyCardText: {
      display: 'block',
      padding: '10px 4px',
      color: c.text,
      fontSize: 26,
      lineHeight: 1.25,
      overflowWrap: 'anywhere',
    },
    studyOptionsGrid: {
      display: 'grid',
      gap: 10,
    },
    studyOptionButton: {
      minHeight: 48,
      padding: '10px 16px',
      border: `1px solid ${c.borderStrong}`,
      borderRadius: 8,
      background: c.surface,
      color: c.text,
      fontSize: 15,
      fontWeight: 700,
      textAlign: 'center',
      overflowWrap: 'anywhere',
      cursor: 'pointer',
    },
    studyOptionCorrect: {
      border: `1px solid ${c.success}`,
      background: c.success,
      color: c.successText,
    },
    studyOptionWrong: {
      border: `1px solid ${c.danger}`,
      background: c.danger,
      color: c.dangerText,
    },
    studyFlipPerspective: {
      height: 220,
      perspective: 1000,
      cursor: 'pointer',
      outline: 'none',
    },
    studyFlipText: {
      fontSize: 26,
      lineHeight: 1.25,
      textAlign: 'center',
      overflowWrap: 'anywhere',
    },
    studyFlipHint: {
      textAlign: 'center',
      fontSize: 14,
      color: c.textMuted,
    },
    selfGradeRow: {
      display: 'grid',
      gridTemplateColumns: '1fr 1fr',
      gap: 10,
    },
    selfGradeButton: {
      display: 'grid',
      justifyItems: 'center',
      gap: 2,
      minHeight: 76,
      border: 0,
      borderRadius: 12,
      fontSize: 15,
      fontWeight: 800,
      cursor: 'pointer',
      touchAction: 'manipulation',
    },
    selfGradeIcon: {
      fontSize: 30,
      lineHeight: 1,
    },
    selfGradeKnown: {
      background: c.success,
      color: c.successText,
    },
    selfGradeUnknown: {
      background: c.danger,
      color: c.dangerText,
    },
    studyRepeatNote: {
      fontWeight: 400,
      color: c.textMuted,
    },
    studyDoneScore: {
      margin: 0,
      fontSize: 20,
      fontWeight: 800,
      textAlign: 'center',
    },
    studyContinueButton: {
      minHeight: 44,
      border: 0,
      borderRadius: 8,
      background: c.accent,
      color: c.accentText,
      fontSize: 14,
      fontWeight: 800,
      cursor: 'pointer',
    },
    studyDoneText: {
      margin: 0,
      color: c.text,
      fontSize: 16,
      lineHeight: 1.4,
      textAlign: 'center',
    },
    studyCloseWideButton: {
      width: '100%',
      minHeight: 40,
      border: `1px solid ${c.border}`,
      borderRadius: 8,
      background: c.surface,
      color: c.textSecondary,
      fontSize: 14,
      fontWeight: 700,
      cursor: 'pointer',
    },
  };
}

export default App;
