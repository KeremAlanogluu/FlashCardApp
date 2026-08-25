import { useEffect, useMemo, useRef, useState } from 'react';
import { createWorker, OEM, PSM } from 'tesseract.js';

const OCR_LANGUAGES = ['eng', 'tur'];

const TRANSLATION_LANGUAGES = [
  { code: 'tr', label: 'Turkish' },
  { code: 'en', label: 'English' },
  { code: 'fr', label: 'French' },
];

const SAVED_CARDS_STORAGE_KEY = 'ocr-flashcard-saved-cards-v1';

const emptyMetrics = {
  naturalWidth: 0,
  naturalHeight: 0,
  renderedWidth: 0,
  renderedHeight: 0,
};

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

function getCardType(text) {
  const wordCount = cleanText(text).split(/\s+/).filter(Boolean).length;
  return wordCount <= 1 ? 'word' : 'sentence';
}

function buildRangeText(items, startIndex, endIndex) {
  const minIndex = Math.min(startIndex, endIndex);
  const maxIndex = Math.max(startIndex, endIndex);

  return cleanText(
    items
      .slice(minIndex, maxIndex + 1)
      .map((item) => item.text)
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

function Flashcard({ card, onDelete }) {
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

function App() {
  const imageRef = useRef(null);
  const objectUrlRef = useRef(null);
  const translationRequestRef = useRef(0);

  const [image, setImage] = useState(null);
  const [boxes, setBoxes] = useState([]);
  const [selectedText, setSelectedText] = useState(null);
  const [selectionMode, setSelectionMode] = useState('word');
  const [rangeStartIndex, setRangeStartIndex] = useState(null);
  const [selectedRange, setSelectedRange] = useState(null);
  const [translatedText, setTranslatedText] = useState('');
  const [translations, setTranslations] = useState({});
  const [isTranslating, setIsTranslating] = useState(false);
  const [sourceLanguage, setSourceLanguage] = useState('tr');
  const [targetLanguage, setTargetLanguage] = useState('en');
  const [savedCards, setSavedCards] = useState(() => loadSavedCards());
  const [status, setStatus] = useState('Upload a photo of a book page.');
  const [progress, setProgress] = useState(0);
  const [isProcessing, setIsProcessing] = useState(false);
  const [ocrText, setOcrText] = useState('');
  const [boxSource, setBoxSource] = useState(null);
  const [metrics, setMetrics] = useState(emptyMetrics);

  const canDrawBoxes = metrics.naturalWidth > 0 && metrics.naturalHeight > 0;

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

  const overlayBoxes = useMemo(() => {
    if (!canDrawBoxes) return [];

    return boxes.map((box, index) => {
      const left = (box.bbox.x0 / metrics.naturalWidth) * 100;
      const top = (box.bbox.y0 / metrics.naturalHeight) * 100;
      const width = ((box.bbox.x1 - box.bbox.x0) / metrics.naturalWidth) * 100;
      const height = ((box.bbox.y1 - box.bbox.y0) / metrics.naturalHeight) * 100;
      const isRangeStart = rangeStartIndex === index;
      const isInSelectedRange =
        selectedRange &&
        index >= Math.min(selectedRange.start, selectedRange.end) &&
        index <= Math.max(selectedRange.start, selectedRange.end);

      return {
        ...box,
        index,
        isRangeStart,
        isInSelectedRange,
        style: {
          left: `${left}%`,
          top: `${top}%`,
          width: `${width}%`,
          height: `${height}%`,
        },
      };
    });
  }, [
    boxes,
    canDrawBoxes,
    metrics.naturalHeight,
    metrics.naturalWidth,
    rangeStartIndex,
    selectedRange,
  ]);

  useEffect(() => {
    return () => {
      if (objectUrlRef.current) URL.revokeObjectURL(objectUrlRef.current);
    };
  }, []);

  useEffect(() => {
    persistSavedCards(savedCards);
  }, [savedCards]);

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
    setTranslatedText(translations[targetLanguage] ?? '');
  }, [targetLanguage, translations]);

  useEffect(() => {
    const imageElement = imageRef.current;
    if (!imageElement) return undefined;

    const updateMetrics = () => {
      setMetrics({
        naturalWidth: imageElement.naturalWidth || 0,
        naturalHeight: imageElement.naturalHeight || 0,
        renderedWidth: imageElement.clientWidth || 0,
        renderedHeight: imageElement.clientHeight || 0,
      });
    };

    updateMetrics();

    const observer = new ResizeObserver(updateMetrics);
    observer.observe(imageElement);
    window.addEventListener('resize', updateMetrics);

    return () => {
      observer.disconnect();
      window.removeEventListener('resize', updateMetrics);
    };
  }, [image]);

  const handleImageUpload = (event) => {
    const file = event.target.files?.[0];
    if (!file) return;

    if (objectUrlRef.current) URL.revokeObjectURL(objectUrlRef.current);

    const nextImageUrl = URL.createObjectURL(file);
    objectUrlRef.current = nextImageUrl;

    setImage(nextImageUrl);
    setBoxes([]);
    setSelectedText(null);
    setRangeStartIndex(null);
    setSelectedRange(null);
    setTranslatedText('');
    setTranslations({});
    setIsTranslating(false);
    setOcrText('');
    setBoxSource(null);
    setProgress(0);
    setStatus('Preparing OCR worker...');

    extractText(file);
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

    try {
      setIsTranslating(true);
      setTranslatedText('');
      setTranslations({});

      const targets = TRANSLATION_LANGUAGES
        .map((language) => language.code)
        .filter((languageCode) => languageCode !== source);
      const results = await Promise.all(
        targets.map(async (targetCode) => {
          const endpoint = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(
            cleanedText,
          )}&langpair=${encodeURIComponent(`${source}|${targetCode}`)}`;
          const response = await fetch(endpoint);

          if (!response.ok) {
            throw new Error(`Translation service did not respond (${response.status})`);
          }

          const result = await response.json();
          const translated = cleanText(result?.responseData?.translatedText);

          return [
            targetCode,
            result?.responseStatus && result.responseStatus >= 400
              ? result?.responseDetails || 'No translation result found.'
              : translated || 'No translation result found.',
          ];
        }),
      );

      if (translationRequestRef.current === requestId) {
        const nextTranslations = Object.fromEntries(results);
        setTranslations(nextTranslations);
        setTranslatedText(nextTranslations[target] || 'No translation result found.');
      }
    } catch (error) {
      console.error(error);

      if (translationRequestRef.current === requestId) {
        setTranslatedText('An error occurred during translation.');
        setTranslations({});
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

  const handleBoxClick = (box, index) => {
    if (selectionMode === 'word') {
      setRangeStartIndex(null);
      setSelectedRange(null);
      selectAndTranslate(box.text);
      return;
    }

    if (rangeStartIndex === null || selectedRange) {
      setRangeStartIndex(index);
      setSelectedRange(null);
      setSelectedText(cleanText(box.text));
      setTranslatedText('');
      setTranslations({});
      return;
    }

    const rangeText = buildRangeText(boxes, rangeStartIndex, index);

    setSelectedRange({ start: rangeStartIndex, end: index });
    setRangeStartIndex(null);
    selectAndTranslate(rangeText);
  };

  const handleSelectionModeChange = (nextMode) => {
    setSelectionMode(nextMode);
    setRangeStartIndex(null);
    setSelectedRange(null);
  };

  const handleClearRangeSelection = () => {
    setRangeStartIndex(null);
    setSelectedRange(null);
    setSelectedText(null);
    setTranslatedText('');
    setTranslations({});
  };

  const handleSaveCard = () => {
    const original = cleanText(selectedText);
    const translated = cleanText(translatedText);

    if (!original || !translated || isTranslating) return;

    const cardType = getCardType(original);
    const nextCard = {
      id: `${Date.now()}-${original.toLowerCase()}-${targetLanguage}`,
      originalText: original,
      translatedText: translated,
      type: cardType,
      sourceLanguage,
      targetLanguage,
      createdAt: new Date().toISOString(),
    };

    setSavedCards((currentCards) => {
      const alreadySaved = currentCards.some(
        (card) =>
          card.originalText.toLowerCase() === original.toLowerCase() &&
          card.translatedText.toLowerCase() === translated.toLowerCase() &&
          (card.type ?? getCardType(card.originalText)) === cardType &&
          card.sourceLanguage === sourceLanguage &&
          card.targetLanguage === targetLanguage,
      );

      if (alreadySaved) return currentCards;
      return [nextCard, ...currentCards];
    });
  };

  const handleDeleteCard = (cardId) => {
    setSavedCards((currentCards) => currentCards.filter((card) => card.id !== cardId));
  };

  const extractText = async (fileObject) => {
    let worker;

    try {
      setIsProcessing(true);

      worker = await createWorker(OCR_LANGUAGES, OEM.LSTM_ONLY, {
        logger: (message) => {
          if (message.status) setStatus(message.status);
          if (typeof message.progress === 'number') {
            setProgress(Math.round(message.progress * 100));
          }
        },
      });

      await worker.setParameters({
        tessedit_pageseg_mode: PSM.SINGLE_BLOCK,
        preserve_interword_spaces: '1',
        user_defined_dpi: '300',
      });

      const { data } = await worker.recognize(
        fileObject,
        {},
        {
          text: true,
          blocks: true,
          hocr: true,
          tsv: true,
        },
      );

      const normalized = normalizeOcrBoxes(data);
      const fallbackImage = imageRef.current;
      const fallbackBoxes = buildApproximateLineBoxes(
        data?.text,
        fallbackImage?.naturalWidth ?? 0,
        fallbackImage?.naturalHeight ?? 0,
      );
      const finalBoxes = normalized.boxes.length > 0 ? normalized.boxes : fallbackBoxes;
      const finalSource = normalized.boxes.length > 0 ? normalized.source : 'approx-line';

      setOcrText(data?.text ?? '');
      setBoxes(finalBoxes);
      setBoxSource(finalBoxes.length > 0 ? finalSource : normalized.source);

      if (finalBoxes.length > 0) {
        setStatus(
          `${finalBoxes.length} clickable boxes ready (${finalSource}).`,
        );
      } else {
        setStatus('Text was read but Tesseract did not produce coordinates.');
      }
    } catch (error) {
      console.error(error);
      setStatus(`OCR error: ${error?.message ?? 'Unknown error'}`);
    } finally {
      if (worker) await worker.terminate();
      setIsProcessing(false);
    }
  };

  return (
    <main style={styles.page}>
      <section style={styles.panel}>
        <div style={styles.header}>
          <div>
            <h1 style={styles.title}>OCR Flashcard</h1>
            <p style={styles.subtitle}>Tap a word or line in the photo.</p>
          </div>

          <label style={styles.fileButton}>
            Upload Image
            <input
              type="file"
              accept="image/*"
              onChange={handleImageUpload}
              style={styles.fileInput}
            />
          </label>
        </div>

        <div style={styles.statusRow}>
          <span>{status}</span>
          {isProcessing && <strong>{progress}%</strong>}
        </div>

        {isProcessing && (
          <div style={styles.progressTrack} aria-label="OCR progress">
            <div style={{ ...styles.progressBar, width: `${progress}%` }} />
          </div>
        )}

        <div style={styles.contentGrid}>
          <div style={styles.imageStage}>
            {!image && <div style={styles.placeholder}>No image selected yet.</div>}

            {image && (
              <div
                style={{
                  ...styles.imageWrap,
                  width: metrics.naturalWidth
                    ? `min(100%, ${metrics.naturalWidth}px)`
                    : '100%',
                }}
              >
                <img
                  ref={imageRef}
                  src={image}
                  alt="Uploaded page for OCR"
                  onLoad={() => {
                    const imageElement = imageRef.current;
                    if (!imageElement) return;

                    setMetrics({
                      naturalWidth: imageElement.naturalWidth || 0,
                      naturalHeight: imageElement.naturalHeight || 0,
                      renderedWidth: imageElement.clientWidth || 0,
                      renderedHeight: imageElement.clientHeight || 0,
                    });
                  }}
                  style={styles.image}
                />

                <div style={styles.overlay} aria-label="Clickable OCR boxes">
                  {overlayBoxes.map((box) => (
                    <button
                      key={box.id}
                      type="button"
                      title={box.text}
                      aria-label={`Select text: ${box.text}`}
                      onClick={() => handleBoxClick(box, box.index)}
                      style={{
                        ...styles.box,
                        ...(box.isRangeStart ? styles.rangeStartBox : {}),
                        ...(box.isInSelectedRange ? styles.rangeSelectedBox : {}),
                        ...box.style,
                      }}
                    />
                  ))}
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
              </div>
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
              <strong style={styles.selected}>{selectedText ?? '...'}</strong>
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
              <strong style={styles.translation}>
                {isTranslating
                  ? 'Translating...'
                  : translatedText || 'The translation will appear here once a word is selected.'}
              </strong>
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
                        : translations[language.code] || '-'}
                    </span>
                  </div>
                ))}
              </div>
            </div>

            <div style={styles.resultBlock}>
              <span style={styles.label}>Box source</span>
              <strong style={styles.value}>{boxSource ?? 'Waiting'}</strong>
            </div>

            <div style={styles.resultBlock}>
              <span style={styles.label}>Box count</span>
              <strong style={styles.value}>{boxes.length}</strong>
            </div>

            <div style={styles.textBlock}>
              <span style={styles.label}>Recognized text</span>
              <p style={styles.ocrText}>{ocrText || 'The OCR result will appear here.'}</p>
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
                      <Flashcard key={card.id} card={card} onDelete={handleDeleteCard} />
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
                      <Flashcard key={card.id} card={card} onDelete={handleDeleteCard} />
                    ))}
                  </div>
                )}
              </section>
            </div>
          )}
        </section>
      </section>
    </main>
  );
}

const styles = {
  page: {
    minHeight: '100vh',
    margin: 0,
    padding: 24,
    boxSizing: 'border-box',
    background: '#f5f7fb',
    color: '#172033',
    fontFamily:
      'Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
  },
  panel: {
    width: 'min(1180px, 100%)',
    margin: '0 auto',
  },
  header: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 16,
    marginBottom: 18,
  },
  title: {
    margin: 0,
    fontSize: 28,
    lineHeight: 1.15,
  },
  subtitle: {
    margin: '6px 0 0',
    color: '#5c667a',
    fontSize: 15,
  },
  fileButton: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: 42,
    padding: '0 16px',
    borderRadius: 8,
    background: '#175ddc',
    color: '#fff',
    fontWeight: 700,
    cursor: 'pointer',
  },
  fileInput: {
    display: 'none',
  },
  statusRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
    minHeight: 28,
    color: '#35405a',
    fontSize: 14,
  },
  progressTrack: {
    height: 8,
    margin: '8px 0 18px',
    overflow: 'hidden',
    borderRadius: 999,
    background: '#dce3ef',
  },
  progressBar: {
    height: '100%',
    background: '#175ddc',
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
    border: '1px solid #d9e0eb',
    borderRadius: 8,
    background: '#fff',
    overflow: 'hidden',
  },
  placeholder: {
    display: 'grid',
    minHeight: 330,
    placeItems: 'center',
    color: '#68758c',
    border: '1px dashed #b8c2d2',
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
  overlay: {
    position: 'absolute',
    inset: 0,
    pointerEvents: 'none',
  },
  box: {
    position: 'absolute',
    minWidth: 4,
    minHeight: 4,
    padding: 0,
    border: '2px solid rgba(220, 38, 38, 0.9)',
    borderRadius: 2,
    background: 'rgba(220, 38, 38, 0.12)',
    cursor: 'pointer',
    pointerEvents: 'auto',
    boxSizing: 'border-box',
    touchAction: 'manipulation',
  },
  rangeStartBox: {
    border: '2px solid rgba(23, 93, 220, 0.95)',
    background: 'rgba(23, 93, 220, 0.18)',
  },
  rangeSelectedBox: {
    border: '2px solid rgba(23, 93, 220, 0.95)',
    background: 'rgba(23, 93, 220, 0.24)',
  },
  sidebar: {
    display: 'grid',
    gap: 12,
  },
  resultBlock: {
    padding: 14,
    border: '1px solid #d9e0eb',
    borderRadius: 8,
    background: '#fff',
  },
  textBlock: {
    padding: 14,
    border: '1px solid #d9e0eb',
    borderRadius: 8,
    background: '#fff',
  },
  translationBlock: {
    padding: 14,
    border: '1px solid #b8d6c2',
    borderRadius: 8,
    background: '#f1fbf4',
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
    color: '#4f6258',
    fontSize: 11,
    fontWeight: 700,
    textTransform: 'uppercase',
  },
  select: {
    width: '100%',
    minHeight: 36,
    padding: '0 8px',
    border: '1px solid #a7c7b3',
    borderRadius: 6,
    background: '#fff',
    color: '#172033',
    fontSize: 14,
  },
  label: {
    display: 'block',
    marginBottom: 8,
    color: '#68758c',
    fontSize: 12,
    fontWeight: 700,
    textTransform: 'uppercase',
  },
  selected: {
    display: 'block',
    minHeight: 28,
    fontSize: 24,
    lineHeight: 1.2,
    overflowWrap: 'anywhere',
  },
  selectionControls: {
    display: 'grid',
    gridTemplateColumns: '1fr 1fr',
    gap: 8,
    marginBottom: 10,
  },
  selectionButton: {
    minHeight: 34,
    border: '1px solid #cbd7e8',
    borderRadius: 7,
    background: '#fff',
    color: '#35405a',
    fontSize: 13,
    fontWeight: 800,
    cursor: 'pointer',
  },
  activeSelectionButton: {
    border: '1px solid #175ddc',
    background: '#175ddc',
    color: '#fff',
  },
  rangeHelp: {
    display: 'grid',
    gap: 8,
    marginBottom: 10,
    padding: 9,
    borderRadius: 7,
    background: '#eef5ff',
    color: '#35405a',
    fontSize: 12,
    lineHeight: 1.35,
  },
  clearRangeButton: {
    justifySelf: 'start',
    minHeight: 28,
    padding: '0 10px',
    border: '1px solid #b8c7df',
    borderRadius: 6,
    background: '#fff',
    color: '#35405a',
    fontSize: 12,
    fontWeight: 800,
    cursor: 'pointer',
  },
  value: {
    display: 'block',
    fontSize: 18,
  },
  translation: {
    display: 'block',
    minHeight: 28,
    color: '#17643a',
    fontSize: 21,
    lineHeight: 1.25,
    overflowWrap: 'anywhere',
  },
  saveCardButton: {
    width: '100%',
    minHeight: 40,
    marginTop: 12,
    border: 0,
    borderRadius: 8,
    background: '#17643a',
    color: '#fff',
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
    border: '1px solid #d3e6d9',
    borderRadius: 6,
    background: '#fff',
  },
  translationItemLabel: {
    color: '#4f6258',
    fontSize: 11,
    fontWeight: 700,
    textTransform: 'uppercase',
  },
  translationItemText: {
    color: '#23352b',
    fontSize: 14,
    lineHeight: 1.35,
    overflowWrap: 'anywhere',
  },
  ocrText: {
    maxHeight: 280,
    margin: 0,
    overflow: 'auto',
    whiteSpace: 'pre-wrap',
    color: '#35405a',
    lineHeight: 1.5,
  },
  savedSection: {
    marginTop: 22,
    padding: 16,
    border: '1px solid #d9e0eb',
    borderRadius: 8,
    background: '#fff',
  },
  savedHeader: {
    display: 'flex',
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
    color: '#68758c',
    fontSize: 14,
  },
  savedCount: {
    flex: '0 0 auto',
    padding: '7px 10px',
    borderRadius: 999,
    background: '#eef3fb',
    color: '#35405a',
    fontSize: 13,
  },
  savedStats: {
    display: 'flex',
    flexWrap: 'wrap',
    justifyContent: 'flex-end',
    gap: 8,
  },
  emptyCards: {
    display: 'grid',
    minHeight: 118,
    placeItems: 'center',
    border: '1px dashed #b8c2d2',
    borderRadius: 8,
    color: '#68758c',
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
    borderBottom: '1px solid #e3e9f2',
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
    background: '#f1fbf4',
    color: '#17643a',
    fontSize: 13,
    fontWeight: 800,
  },
  emptyCategory: {
    display: 'grid',
    minHeight: 86,
    placeItems: 'center',
    border: '1px dashed #d0d8e5',
    borderRadius: 8,
    color: '#68758c',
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
    height: 168,
    perspective: 1000,
    cursor: 'pointer',
    outline: 'none',
  },
  sentenceCardPerspective: {
    height: 210,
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
    boxShadow: '0 10px 24px rgba(23, 32, 51, 0.12)',
    overflow: 'hidden',
  },
  flashcardFront: {
    border: '1px solid #cbd7e8',
    background: '#f8fbff',
  },
  flashcardBack: {
    border: '1px solid #a8ceb6',
    background: '#f1fbf4',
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
    border: '1px solid rgba(23, 32, 51, 0.16)',
    borderRadius: 999,
    background: '#fff',
    color: '#5c667a',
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
    background: 'rgba(23, 93, 220, 0.1)',
    color: '#175ddc',
    fontSize: 11,
    fontWeight: 800,
    textTransform: 'uppercase',
  },
  cardMainText: {
    display: 'block',
    width: '100%',
    padding: '12px 4px',
    color: '#172033',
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
    color: '#68758c',
    fontSize: 12,
    textAlign: 'center',
  },
};

export default App;
