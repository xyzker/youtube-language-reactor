(function () {
  'use strict';

  const {
    getFontStack,
    loadSettings,
    normalizeSourceLang,
    normalizeSubtitlePosition,
    saveSettings,
    STORAGE_KEYS,
    trackMatchesLang
  } = globalThis.YTLR_SETTINGS;
  const {
    collectPhraseWordRuns,
    countPhraseWords,
    getSavedPhraseWordLists,
    normalizeSelectedPhrase,
    renderTokenizedFragment
  } = globalThis.YTLR_TOKENIZER;
  const AI = globalThis.YTLR_AI;
  const AI_TRACK_VALUE = AI.AI_TRACK_VALUE;

  const BRIDGE_SOURCE = 'YTLR_BRIDGE';
  const CONTENT_SOURCE = 'YTLR_CONTENT';
  const OVERLAY_MARGIN = 12;
  const DRAG_THRESHOLD_PX = 5;
  const MAX_TOOLTIP_EXAMPLES = 2;

  const state = {
    settings: null,
    videoId: '',
    lang: '',
    langPref: null,
    tracks: [],
    selectedVssId: '',
    cues: [],
    activeCueIndex: -1,
    domFallbackText: '',
    lastRenderedOverlayText: null,
    lastRenderedOverlayCn: null,
    lineTranslations: new Map(),
    pendingLineTranslations: new Set(),
    aiTrack: null,
    aiSelected: false,
    aiUserChosen: false,
    aiEligible: false,
    aiWorking: false,
    aiProblem: null,
    aiProblemDetail: '',
    aiProgress: { doneMs: 0, totalMs: null },
    aiKeyConfigured: false,
    aiRunToken: 0,
    aiRequestId: '',
    aiRetryNote: '',
    savedWords: new Set(),
    dictCache: new Map(),
    cueRowElements: [],
    filteredCueIndices: null,
    searchQuery: '',
    sidebarCollapsed: false,
    fullscreenSidebarOpen: false,
    manualScrollUntil: 0,
    tooltip: {
      visible: false,
      pinned: false,
      mode: 'word',
      pausedByHover: false,
      pausedByClick: false,
      savedWhileLoading: false,
      word: '',
      displayWord: '',
      context: '',
      entry: null,
      anchorEl: null,
      hoverIntentTimer: null,
      hideTimer: null,
      lookupSeq: 0
    }
  };

  let playerEl = null;
  let videoEl = null;
  let overlayEl = null;
  let overlayBoxEl = null;
  let overlayEnEl = null;
  let overlayCnEl = null;
  let playerBtnEl = null;
  let sidebarEl = null;
  let sidebarStatusEl = null;
  let aiPanelEl = null;
  let trackSelectEl = null;
  let searchInputEl = null;
  let cueListEl = null;
  let tooltipEl = null;

  let syncTimer = null;
  let playerResizeObserver = null;
  let overlayResizeObserver = null;
  let overlayPosRaf = 0;
  let captionDomObserver = null;
  let secondaryObserver = null;
  let renderBatchToken = 0;
  let cachedVoices = [];

  const dragState = {
    active: false,
    moved: false,
    pointerId: null,
    startClientX: 0,
    startClientY: 0,
    baseX: 0,
    baseY: 0,
    currentX: 0,
    currentY: 0,
    immediate: false,
    suppressClick: false,
    suppressClickTimer: null
  };

  function initVoices() {
    if (!('speechSynthesis' in window)) return;
    cachedVoices = window.speechSynthesis.getVoices() || [];
    window.speechSynthesis.addEventListener('voiceschanged', () => {
      cachedVoices = window.speechSynthesis.getVoices() || [];
    });
  }

  // Manual override from the popup; empty string means automatic detection from
  // the video's caption tracks.
  function preferredLang() {
    const pref = normalizeSourceLang(state.settings?.sourceLang);
    return pref === 'auto' ? '' : pref;
  }

  // The subtitle language currently being studied (drives track choice, word
  // tokenizing, dictionary lookups and pronunciation).
  function currentLang() {
    if (state.lang === 'ja' || state.lang === 'en' || state.lang === 'ko') return state.lang;
    return preferredLang() || 'en';
  }

  // What the page bridge should resolve: an explicit language or "auto".
  function requestLang() {
    return preferredLang() || 'auto';
  }

  function langLabel(lang = currentLang()) {
    if (lang === 'ja') return '日文';
    if (lang === 'ko') return '韩文';
    return '英文';
  }

  function missingTrackLabel() {
    return preferredLang()
      ? `未检测到${langLabel(preferredLang())}字幕轨`
      : '未检测到英语、日语或韩语字幕轨';
  }

  function sendRuntimeMessage(msg) {
    return new Promise((resolve) => {
      try {
        if (!chrome?.runtime?.id) {
          resolve(null);
          return;
        }
        chrome.runtime.sendMessage(msg, (response) => {
          if (chrome.runtime.lastError) {
            resolve(null);
            return;
          }
          resolve(response);
        });
      } catch (_err) {
        resolve(null);
      }
    });
  }

  function postToBridge(type, payload) {
    window.postMessage(
      {
        source: CONTENT_SOURCE,
        type,
        payload
      },
      '*'
    );
  }

  // The page bridge intercepts YouTube's T (theater mode) shortcut while the
  // player is fullscreen, and asks us to toggle the transcript panel instead.
  let lastFullscreenShortcutEnabled = null;
  function syncFullscreenShortcutSetting(enabled) {
    const next = Boolean(enabled);
    if (next === lastFullscreenShortcutEnabled) return;
    lastFullscreenShortcutEnabled = next;
    postToBridge('SET_FULLSCREEN_SHORTCUT_ENABLED', { enabled: next });
  }

  function getWatchVideoId() {
    try {
      if (location.pathname === '/watch') {
        return new URLSearchParams(location.search).get('v') || '';
      }
      const liveMatch = location.pathname.match(/^\/live\/([^/?#]+)/);
      if (liveMatch) return liveMatch[1];
      return '';
    } catch (_e) {
      return '';
    }
  }

  function formatTimestamp(ms) {
    const totalSec = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(totalSec / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    const s = totalSec % 60;
    const pad = (n) => String(n).padStart(2, '0');
    return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
  }

  function findCueIndexAt(timeMs) {
    const cues = state.cues;
    if (!cues || cues.length === 0) return -1;
    let lo = 0;
    let hi = cues.length - 1;
    let candidate = -1;

    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (cues[mid].startMs <= timeMs) {
        candidate = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }

    if (candidate >= 0 && timeMs <= cues[candidate].endMs) {
      return candidate;
    }
    return -1;
  }

  // YouTube ships subtitles as tiny fragments. Merge them into full-width lines
  // so the overlay reads like a sentence instead of a two-word stub.
  function buildCueTimeline(cues) {
    const cueGroup = globalThis.YTLR_CUE_GROUP;
    if (!cueGroup || typeof cueGroup.groupCues !== 'function') return cues;
    try {
      return cueGroup.groupCues(cues, { lang: currentLang() });
    } catch (err) {
      console.warn('[YTLR] cue grouping failed, using raw cues:', err?.message || err);
      return cues;
    }
  }

  // ==================== Audio Pronunciation ====================
  let speakTtsTimer = null;
  let phraseClickGuardUntil = 0;

  function pickTtsVoice() {
    if (!cachedVoices.length && 'speechSynthesis' in window) {
      cachedVoices = window.speechSynthesis.getVoices() || [];
    }
    if (currentLang() === 'ja') {
      const jaNames = ['Google 日本語', 'Microsoft Nanami', 'Microsoft Keita', 'Kyoko', 'Otoya', 'O-ren'];
      for (const name of jaNames) {
        const hit = cachedVoices.find((v) => v.name?.includes(name));
        if (hit) return hit;
      }
      return (
        cachedVoices.find((v) => v.lang?.toLowerCase().startsWith('ja')) ||
        cachedVoices.find((v) => v.lang?.toLowerCase().startsWith('en')) ||
        null
      );
    }
    if (currentLang() === 'ko') {
      const koNames = ['Google 한국의', 'Microsoft SunHi', 'Microsoft Heami', 'Microsoft Yuna', 'Yuna', 'SunHi'];
      for (const name of koNames) {
        const hit = cachedVoices.find((v) => v.name?.includes(name));
        if (hit) return hit;
      }
      return (
        cachedVoices.find((v) => v.lang?.toLowerCase().startsWith('ko')) ||
        cachedVoices.find((v) => v.lang?.toLowerCase().startsWith('en')) ||
        null
      );
    }

    const accent = state.settings?.accent || 'us';
    const targetPrefix = accent === 'uk' ? 'en-gb' : 'en-us';
    const preferredNames =
      accent === 'uk'
        ? ['Google UK English', 'Microsoft Sonia', 'Microsoft Ryan', 'Daniel', 'Kate']
        : ['Google US English', 'Microsoft Aria', 'Microsoft Jenny', 'Samantha', 'Alex'];

    for (const name of preferredNames) {
      const hit = cachedVoices.find((v) => v.name.includes(name));
      if (hit) return hit;
    }
    const exactLocale = cachedVoices.find((v) => v.lang?.toLowerCase().startsWith(targetPrefix));
    if (exactLocale) return exactLocale;
    return cachedVoices.find((v) => v.lang?.toLowerCase().startsWith('en')) || null;
  }

  function speakWithTTS(word) {
    if (!word || !('speechSynthesis' in window)) return;
    try {
      clearTimeout(speakTtsTimer);
      window.speechSynthesis.cancel();
      speakTtsTimer = setTimeout(() => {
        try {
          const utter = new SpeechSynthesisUtterance(word);
          const lang = currentLang();
          const accent = state.settings?.accent || 'us';
          utter.lang =
            lang === 'ja'
              ? 'ja-JP'
              : lang === 'ko'
                ? 'ko-KR'
                : accent === 'uk'
                  ? 'en-GB'
                  : 'en-US';
          utter.rate = Math.min(1.5, Math.max(0.6, Number(state.settings?.speechRate) || 1.0));
          const voice = pickTtsVoice();
          if (voice) utter.voice = voice;
          window.speechSynthesis.speak(utter);
        } catch (_e) {}
      }, 20);
    } catch (_err) {}
  }

  async function pronounceWord(word, audioUrlHint, buttonEl) {
    if (!word) return;
    const speakBtn = buttonEl || tooltipEl?.querySelector('.ytlr-tt-speak-btn');
    if (speakBtn) {
      speakBtn.classList.add('ytlr-speaking');
      setTimeout(() => speakBtn.classList.remove('ytlr-speaking'), 700);
    }

    if (state.settings?.audioEngine === 'tts') {
      speakWithTTS(word);
      return;
    }

    const res = await sendRuntimeMessage({
      type: 'PLAY_WORD_AUDIO',
      word,
      lang: currentLang(),
      audioUrl: audioUrlHint || '',
      accent: state.settings?.accent || 'us',
      rate: state.settings?.speechRate || 1.0
    });

    if (!res?.ok) {
      speakWithTTS(word);
    }
  }

  // ==================== Phrase Selection ====================
  const MAX_PHRASE_CHARS = 300;

  function createSelectionAnchor(range, fallbackRect) {
    let clonedRange = null;
    try {
      clonedRange = range.cloneRange();
    } catch (_err) {}

    return {
      get isConnected() {
        if (!clonedRange) return false;
        try {
          return Boolean(clonedRange.startContainer?.isConnected && clonedRange.endContainer?.isConnected);
        } catch (_err) {
          return false;
        }
      },
      getBoundingClientRect() {
        if (clonedRange) {
          try {
            const rect = clonedRange.getBoundingClientRect();
            if (rect && (rect.width > 0 || rect.height > 0)) return rect;
          } catch (_err) {}
        }
        return fallbackRect;
      }
    };
  }

  function getWordSpanAtBoundary(container, root) {
    const el = container?.nodeType === 1 ? container : container?.parentElement;
    const wordEl = el?.closest?.('.ytlr-word');
    if (!wordEl || !root.contains(wordEl)) return null;
    return wordEl;
  }

  // Word snapping: if a drag starts or ends inside a word, pull that boundary
  // out to the whole word so users never have to hit the exact letters.
  function snapRangeToWordBoundaries(range, root) {
    const startWord = getWordSpanAtBoundary(range.startContainer, root);
    const endWord = getWordSpanAtBoundary(range.endContainer, root);
    if (!startWord && !endWord) return false;

    const before = range.toString();
    try {
      if (startWord) range.setStart(startWord, 0);
      if (endWord) range.setEnd(endWord, endWord.childNodes.length);
    } catch (_err) {
      return false;
    }
    return range.toString() !== before;
  }

  function getPhraseSelectionInfo() {
    if (!state.settings?.enabled) return null;
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return null;

    const range = sel.getRangeAt(0);
    const startNode = range.startContainer;
    const endNode = range.endContainer;
    const startEl = startNode?.nodeType === 1 ? startNode : startNode?.parentElement;
    const endEl = endNode?.nodeType === 1 ? endNode : endNode?.parentElement;
    const root = startEl?.closest?.('.ytlr-sub-en, .ytlr-cue-en');
    if (!root || !endEl || !root.contains(endEl)) return null;

    // Partial-letter selections become whole-word selections (highlight included).
    if (snapRangeToWordBoundaries(range, root)) {
      try {
        sel.removeAllRanges();
        sel.addRange(range);
      } catch (_err) {}
    }

    const text = normalizeSelectedPhrase(range.toString(), currentLang());
    if (!text || text.length > MAX_PHRASE_CHARS) return null;

    const wordCount = countPhraseWords(text, currentLang());
    if (wordCount < 2) return null;

    const rect = range.getBoundingClientRect();
    if (!rect || (rect.width <= 0 && rect.height <= 0)) return null;

    return {
      text,
      wordCount,
      range: range.cloneRange(),
      rect,
      context: (root.textContent || '').replace(/\s+/g, ' ').trim()
    };
  }

  function getPhraseAnchorRect() {
    const anchorEl = state.tooltip.anchorEl;
    if (!anchorEl) return null;
    try {
      const rect = anchorEl.getBoundingClientRect?.();
      if (rect && (rect.width > 0 || rect.height > 0)) return rect;
    } catch (_err) {}
    return null;
  }

  // Keeps a phrase card alive only while the pointer is still on the selected
  // text (or on the card itself), not on any other subtitle word.
  function isPointerInsidePhraseCard(clientX, clientY, padding = 6) {
    const rect = getPhraseAnchorRect();
    if (!rect) return false;
    if (
      clientX >= rect.left - padding &&
      clientX <= rect.right + padding &&
      clientY >= rect.top - padding &&
      clientY <= rect.bottom + padding
    ) {
      return true;
    }
    if (tooltipEl && !tooltipEl.classList.contains('ytlr-hidden')) {
      const ttRect = tooltipEl.getBoundingClientRect();
      if (
        clientX >= ttRect.left - padding &&
        clientX <= ttRect.right + padding &&
        clientY >= ttRect.top - padding &&
        clientY <= ttRect.bottom + padding
      ) {
        return true;
      }
    }
    return false;
  }

  // Drop the native selection highlight when the phrase card goes away, but
  // only when the selection still is that phrase (never someone else's).
  function clearPhraseSelection() {
    const phraseText = normalizeSelectedPhrase(state.tooltip.word, currentLang()).toLowerCase();
    if (!phraseText) return;
    try {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || sel.rangeCount === 0) return;
      if (normalizeSelectedPhrase(sel.toString(), currentLang()).toLowerCase() !== phraseText) return;
      sel.removeAllRanges();
    } catch (_err) {}
  }

  async function showPhraseTooltip(info) {
    if (!info?.text) return;

    clearTooltipHideTimer();
    clearTimeout(state.tooltip.hoverIntentTimer);
    setActiveWordHighlight(null);

    // Phrase cards follow the same lifecycle as word hover cards: pause while the
    // pointer stays on them, resume as soon as the pointer leaves.
    if (videoEl && !videoEl.paused && state.settings?.autoPauseOnHover !== false) {
      videoEl.pause();
      state.tooltip.pausedByHover = true;
      state.tooltip.pausedByClick = false;
    } else if (state.tooltip.pausedByClick) {
      state.tooltip.pausedByClick = false;
      state.tooltip.pausedByHover = true;
    }

    state.tooltip.visible = true;
    state.tooltip.pinned = false;
    state.tooltip.savedWhileLoading = false;
    state.tooltip.mode = 'phrase';
    phraseClickGuardUntil = Date.now() + 300;
    state.tooltip.word = info.text;
    state.tooltip.displayWord = info.text;
    state.tooltip.context = info.context || '';
    state.tooltip.lookupSeq += 1;
    const seq = state.tooltip.lookupSeq;
    const anchorEl = createSelectionAnchor(info.range, info.rect);
    state.tooltip.anchorEl = anchorEl;

    const accent = state.settings?.accent || 'us';
    const lang = currentLang();
    const cacheKey = `${lang}:phrase::${info.text.toLowerCase()}::${accent}`;
    const cached = state.dictCache.get(cacheKey) || null;

    state.tooltip.entry = cached;
    const tt = ensureTooltipEl();
    renderTooltipContent(!cached, cached);
    tt.classList.remove('ytlr-hidden');
    positionTooltip(anchorEl);

    if (state.settings?.autoPronounceOnHover !== false) {
      pronounceWord(info.text, cached?.audioUrl || '');
    }

    if (cached) return;

    const res = await sendRuntimeMessage({
      type: 'LOOKUP_PHRASE',
      text: info.text,
      lang,
      accent
    });

    if (seq !== state.tooltip.lookupSeq || !state.tooltip.visible || state.tooltip.mode !== 'phrase') {
      return;
    }

    const entry = res?.entry || {
      word: info.text,
      isPhrase: true,
      wordCount: info.wordCount,
      phonetic: '',
      chineseMeanings: [{ pos: '短语', meanings: ['未查询到短语释义'] }],
      chineseSummary: '未查询到短语释义',
      examples: []
    };

    if (res?.ok && res?.entry) {
      state.dictCache.set(cacheKey, entry);
      const phraseKey = info.text.toLowerCase();
      if (state.tooltip.savedWhileLoading && state.savedWords.has(phraseKey)) {
        sendRuntimeMessage({
          type: 'SAVE_VOCAB',
          item: {
            word: phraseKey,
            phonetic: entry.phonetic || '',
            romaji: getJapaneseRomaji(entry),
            chineseSummary: entry.chineseSummary || '',
            context: state.tooltip.context || ''
          }
        });
      }
    }
    state.tooltip.savedWhileLoading = false;

    state.tooltip.entry = entry;
    renderTooltipContent(false, entry);
    positionTooltip(state.tooltip.anchorEl || anchorEl);
  }

  // ==================== Dictionary Tooltip ====================
  function getTooltipMountRoot() {
    return document.fullscreenElement || document.body;
  }

  function ensureTooltipEl() {
    if (!tooltipEl) {
      tooltipEl = document.createElement('div');
      tooltipEl.className = 'ytlr-tooltip ytlr-hidden';

      tooltipEl.addEventListener('mouseenter', () => {
        clearTooltipHideTimer();
      });
      tooltipEl.addEventListener('mouseleave', () => {
        if (!state.tooltip.pinned) {
          scheduleHideTooltip(220);
        }
      });
      ['click', 'mousedown', 'mouseup', 'dblclick', 'wheel'].forEach((evtName) => {
        tooltipEl.addEventListener(evtName, (e) => e.stopPropagation());
      });
    }

    const mountRoot = getTooltipMountRoot();
    if (tooltipEl.parentElement !== mountRoot) {
      mountRoot.appendChild(tooltipEl);
    }
    return tooltipEl;
  }

  function clearChildren(el) {
    while (el.firstChild) {
      el.removeChild(el.firstChild);
    }
  }

  function appendHighlightedSentence(container, enRich, fallbackEn) {
    const rich = String(enRich || '');
    if (!rich || !rich.includes('<b>')) {
      container.textContent = fallbackEn || rich;
      return;
    }

    const parts = rich.split(/(<b>.*?<\/b>)/gi);
    for (const part of parts) {
      if (!part) continue;
      const match = part.match(/^<b>(.*?)<\/b>$/i);
      if (match) {
        const strong = document.createElement('strong');
        strong.className = 'ytlr-tt-ex-hl';
        strong.textContent = match[1];
        container.appendChild(strong);
      } else {
        container.appendChild(document.createTextNode(part.replace(/<\/?b>/gi, '')));
      }
    }
  }

  function getJapaneseRomaji(entry) {
    if (!entry) return '';
    const saved = String(entry.romaji || '').trim();
    if (saved) return saved;
    const reading = String(entry.reading || entry.phonetic || '').trim();
    if (!reading) return '';
    const convert = globalThis.YTLR_JA?.toRomaji;
    return typeof convert === 'function' ? convert(reading) : '';
  }

  function renderTooltipContent(loading, entry) {
    const el = ensureTooltipEl();
    clearChildren(el);
    const isPhrase = state.tooltip.mode === 'phrase' || Boolean(entry?.isPhrase);
    const lang = currentLang();
    const isJa = lang === 'ja';
    const isKo = lang === 'ko';

    // Header
    const header = document.createElement('div');
    header.className = 'ytlr-tt-header';

    const titleWrap = document.createElement('div');
    titleWrap.className = 'ytlr-tt-title-wrap';

    const wordEl = document.createElement('span');
    wordEl.className = isPhrase ? 'ytlr-tt-word ytlr-tt-phrase-word' : 'ytlr-tt-word';
    wordEl.textContent = state.tooltip.displayWord || state.tooltip.word;
    titleWrap.appendChild(wordEl);

    if (isPhrase) {
      const phraseBadge = document.createElement('span');
      phraseBadge.className = 'ytlr-tt-lemma ytlr-tt-phrase-badge';
      const phraseWordCount =
        Number(entry?.wordCount) || countPhraseWords(state.tooltip.displayWord || state.tooltip.word, lang);
      phraseBadge.textContent = phraseWordCount > 0 ? `短语 · ${phraseWordCount} 词` : '短语';
      titleWrap.appendChild(phraseBadge);
    } else if (entry?.lemma) {
      const lemmaEl = document.createElement('span');
      lemmaEl.className = 'ytlr-tt-lemma';
      lemmaEl.textContent = `原形: ${entry.lemma}`;
      titleWrap.appendChild(lemmaEl);
    }

    const actions = document.createElement('div');
    actions.className = 'ytlr-tt-actions';

    const saveBtn = document.createElement('button');
    saveBtn.type = 'button';
    saveBtn.className = 'ytlr-tt-icon-btn';
    const isSaved = state.savedWords.has(state.tooltip.word.toLowerCase());
    if (isSaved) saveBtn.classList.add('ytlr-saved');
    saveBtn.title = isSaved ? '从生词本移除 (R)' : '加入生词本 (R)';
    saveBtn.textContent = isSaved ? '★' : '☆';
    saveBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleSaveCurrentWord();
    });
    actions.appendChild(saveBtn);

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'ytlr-tt-icon-btn';
    closeBtn.title = '关闭';
    closeBtn.textContent = '×';
    closeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      hideTooltip(true);
    });
    actions.appendChild(closeBtn);

    header.appendChild(titleWrap);
    header.appendChild(actions);
    el.appendChild(header);

    // Phonetic & Speak button row
    const phoneticRow = document.createElement('div');
    phoneticRow.className = 'ytlr-tt-phonetic-row';

    const speakBtn = document.createElement('button');
    speakBtn.type = 'button';
    speakBtn.className = 'ytlr-tt-speak-btn';
    speakBtn.title = isPhrase ? '朗读短语' : '点击发音';

    const accentTag = document.createElement('span');
    accentTag.className = 'ytlr-tt-accent-tag';
    accentTag.textContent = isKo
      ? '韩'
      : isJa
        ? '日'
        : (state.settings?.accent || 'us') === 'uk'
          ? '英'
          : '美';

    const speakerIcon = document.createElement('span');
    speakerIcon.textContent = '🔊';

    const ipaSpan = document.createElement('span');
    ipaSpan.className = 'ytlr-tt-ipa';
    if (entry?.phonetic) {
      ipaSpan.textContent = entry.phonetic;
    } else if (loading) {
      ipaSpan.textContent = isPhrase
        ? '查询短语释义中...'
        : isKo
          ? '查询韩语释义中...'
          : isJa
            ? '查询读音中...'
            : '查询音标中...';
    } else {
      ipaSpan.textContent = isPhrase ? '朗读短语' : '点击朗读';
    }

    speakBtn.appendChild(speakerIcon);
    speakBtn.appendChild(accentTag);
    speakBtn.appendChild(ipaSpan);
    speakBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      pronounceWord(state.tooltip.word, entry?.audioUrl, speakBtn);
    });
    phoneticRow.appendChild(speakBtn);

    const romaji = isJa ? getJapaneseRomaji(entry) : '';
    if (romaji) {
      const romajiSpan = document.createElement('span');
      romajiSpan.className = 'ytlr-tt-romaji';
      romajiSpan.textContent = romaji;
      phoneticRow.appendChild(romajiSpan);
    }

    // Show alternate accent phonetic if different
    if (!isPhrase && entry?.phoneticUs && entry?.phoneticUk && entry.phoneticUs !== entry.phoneticUk) {
      const altIpa = document.createElement('span');
      altIpa.className = 'ytlr-tt-lemma';
      const isUk = state.settings?.accent === 'uk';
      altIpa.textContent = isUk ? `美 ${entry.phoneticUs}` : `英 ${entry.phoneticUk}`;
      phoneticRow.appendChild(altIpa);
    }

    el.appendChild(phoneticRow);

    const divider = document.createElement('div');
    divider.className = 'ytlr-tt-divider';
    el.appendChild(divider);

    if (loading && !entry) {
      const loadingEl = document.createElement('div');
      loadingEl.className = 'ytlr-tt-loading';
      loadingEl.textContent = isPhrase
        ? '正在查询短语释义与双语例句...'
        : isKo
          ? '正在查询中文释义与例句...'
          : isJa
            ? '正在查询中文释义、读音与例句...'
            : '正在查询完整中文释义、音标与例句...';
      el.appendChild(loadingEl);
      return;
    }

    // Scrollable body containing complete Chinese definitions & bilingual examples
    const body = document.createElement('div');
    body.className = 'ytlr-tt-body';

    const cnList = document.createElement('div');
    cnList.className = 'ytlr-tt-cn-list';

    if (Array.isArray(entry?.chineseMeanings) && entry.chineseMeanings.length > 0) {
      for (const item of entry.chineseMeanings) {
        const row = document.createElement('div');
        row.className = 'ytlr-tt-cn-item';

        if (item.pos) {
          const posBadge = document.createElement('span');
          posBadge.className = 'ytlr-tt-pos';
          posBadge.textContent = item.pos;
          row.appendChild(posBadge);
        }

        const textSpan = document.createElement('span');
        textSpan.className = 'ytlr-tt-meaning-text';
        textSpan.textContent = Array.isArray(item.meanings) ? item.meanings.join('；') : '';
        row.appendChild(textSpan);
        cnList.appendChild(row);
      }
    } else {
      const row = document.createElement('div');
      row.className = 'ytlr-tt-cn-item';
      row.textContent = entry?.chineseSummary || '未找到中文释义';
      cnList.appendChild(row);
    }
    body.appendChild(cnList);

    if (!isPhrase && entry?.contractionNote) {
      const note = document.createElement('div');
      note.className = 'ytlr-tt-contraction';
      note.textContent = `完整形式: ${entry.contractionNote}`;
      body.appendChild(note);
    }

    // Example sentences
    const displayExamples = Array.isArray(entry?.examples)
      ? entry.examples.filter((ex) => ex?.en).slice(0, MAX_TOOLTIP_EXAMPLES)
      : [];
    if (displayExamples.length > 0) {
      const exSec = document.createElement('div');
      exSec.className = 'ytlr-tt-ex-section';

      const exTitle = document.createElement('div');
      exTitle.className = 'ytlr-tt-section-title';
      exTitle.textContent = '例句';
      exSec.appendChild(exTitle);

      for (const ex of displayExamples) {
        const exItem = document.createElement('div');
        exItem.className = 'ytlr-tt-ex-item';

        const enRow = document.createElement('div');
        enRow.className = 'ytlr-tt-ex-en-row';

        const exSpeakBtn = document.createElement('button');
        exSpeakBtn.type = 'button';
        exSpeakBtn.className = 'ytlr-tt-ex-speak';
        exSpeakBtn.title = '朗读例句';
        exSpeakBtn.textContent = '🔊';
        exSpeakBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          pronounceWord(ex.en, '', exSpeakBtn);
        });
        enRow.appendChild(exSpeakBtn);

        const enEl = document.createElement('div');
        enEl.className = 'ytlr-tt-ex-en';
        appendHighlightedSentence(enEl, ex.enRich, ex.en);
        enRow.appendChild(enEl);

        exItem.appendChild(enRow);

        if (ex.cn) {
          const cnEl = document.createElement('div');
          cnEl.className = 'ytlr-tt-ex-cn';
          cnEl.textContent = ex.cn;
          exItem.appendChild(cnEl);
        }

        exSec.appendChild(exItem);
      }

      body.appendChild(exSec);
    }

    el.appendChild(body);

    const footer = document.createElement('div');
    footer.className = 'ytlr-tt-footer';
    const hint = document.createElement('span');
    hint.textContent = isPhrase
      ? '已选中短语 · 移开鼠标或按 Esc 关闭'
      : state.tooltip.pinned
        ? '已固定 · Esc 或点击空白关闭'
        : '点击单词可固定卡片';
    const shortcutHint = document.createElement('span');
    shortcutHint.textContent = isSaved
      ? '已收藏 · 按 R 移出'
      : isPhrase
        ? '按 R 收藏短语'
        : '按 R 加入生词本';
    footer.appendChild(hint);
    footer.appendChild(shortcutHint);
    el.appendChild(footer);
  }

  function positionTooltip(anchorEl) {
    if (!tooltipEl || !anchorEl || !anchorEl.isConnected) return;
    const rect = anchorEl.getBoundingClientRect();
    const margin = 12;
    const gap = 10;

    tooltipEl.style.maxHeight = '';
    let ttRect = tooltipEl.getBoundingClientRect();

    let left = rect.left + rect.width / 2 - ttRect.width / 2;
    left = Math.max(margin, Math.min(left, window.innerWidth - ttRect.width - margin));

    const spaceAbove = Math.max(0, rect.top - margin - gap);
    const spaceBelow = Math.max(0, window.innerHeight - rect.bottom - margin - gap);

    let top;
    if (ttRect.height <= spaceAbove) {
      top = rect.top - ttRect.height - gap;
    } else if (ttRect.height <= spaceBelow) {
      top = rect.bottom + gap;
    } else {
      const placeAbove = spaceAbove >= spaceBelow;
      const avail = Math.max(180, placeAbove ? spaceAbove : spaceBelow);
      tooltipEl.style.maxHeight = `${Math.floor(avail)}px`;
      ttRect = tooltipEl.getBoundingClientRect();
      top = placeAbove
        ? Math.max(margin, rect.top - ttRect.height - gap)
        : Math.min(window.innerHeight - ttRect.height - margin, rect.bottom + gap);
    }

    tooltipEl.style.left = `${Math.round(left)}px`;
    tooltipEl.style.top = `${Math.round(top)}px`;
  }

  function setActiveWordHighlight(wordEl) {
    if (state.tooltip.anchorEl && state.tooltip.anchorEl !== wordEl) {
      state.tooltip.anchorEl.classList?.remove('ytlr-word-active');
    }
    if (wordEl) {
      wordEl.classList.add('ytlr-word-active');
    }
    state.tooltip.anchorEl = wordEl || null;
  }

  async function showWordTooltip(wordEl, options) {
    const word = wordEl?.dataset?.word;
    if (!word) return;

    const pinned = Boolean(options?.pinned);
    const shouldPronounce = Boolean(options?.pronounce);

    clearTooltipHideTimer();
    setActiveWordHighlight(wordEl);

    // Handle playback pausing cleanly
    if (videoEl && !videoEl.paused) {
      if (pinned && state.settings?.autoPauseOnHover !== false) {
        videoEl.pause();
        state.tooltip.pausedByClick = true;
        state.tooltip.pausedByHover = false;
      } else if (!pinned && state.settings?.autoPauseOnHover) {
        videoEl.pause();
        state.tooltip.pausedByHover = true;
      }
    } else if (pinned && state.tooltip.pausedByHover) {
      // Promote hover pause to click pause so leaving tooltip won't unexpectedly unpause
      state.tooltip.pausedByHover = false;
      state.tooltip.pausedByClick = true;
    }

    state.tooltip.visible = true;
    state.tooltip.pinned = pinned;
    state.tooltip.mode = 'word';
    state.tooltip.savedWhileLoading = false;
    state.tooltip.word = word;
    state.tooltip.displayWord = wordEl.dataset.display || word;
    state.tooltip.context = wordEl.dataset.context || '';
    state.tooltip.lookupSeq += 1;
    const seq = state.tooltip.lookupSeq;

    const accent = state.settings?.accent || 'us';
    const lang = currentLang();
    const cacheKey = `${lang}:${word}::${accent}`;
    const cached = state.dictCache.get(cacheKey) || null;

    state.tooltip.entry = cached;
    const tt = ensureTooltipEl();
    renderTooltipContent(!cached, cached);
    tt.classList.remove('ytlr-hidden');
    positionTooltip(wordEl);

    if (cached) {
      if (shouldPronounce) {
        pronounceWord(word, cached.audioUrl);
      }
      return;
    }

    if (shouldPronounce) {
      pronounceWord(word, '');
    }

    const res = await sendRuntimeMessage({
      type: 'LOOKUP_WORD',
      word,
      lang,
      accent
    });

    if (seq !== state.tooltip.lookupSeq || !state.tooltip.visible) return;

    const entry = res?.entry || {
      word,
      phonetic: '',
      chineseMeanings: [{ pos: '', meanings: ['未查询到释义'] }],
      chineseSummary: '未查询到释义',
      examples: []
    };

    if (res?.ok && res?.entry) {
      state.dictCache.set(cacheKey, entry);
      const wordKey = word.toLowerCase();
      if (state.tooltip.savedWhileLoading && state.savedWords.has(wordKey)) {
        sendRuntimeMessage({
          type: 'SAVE_VOCAB',
          item: {
            word: wordKey,
            phonetic: entry.phonetic || '',
            romaji: currentLang() === 'ja' ? getJapaneseRomaji(entry) : '',
            chineseSummary: entry.chineseSummary || '',
            context: state.tooltip.context || ''
          }
        });
      }
    }
    state.tooltip.savedWhileLoading = false;

    state.tooltip.entry = entry;
    renderTooltipContent(false, entry);
    positionTooltip(wordEl);
  }

  function clearTooltipHideTimer() {
    clearTimeout(state.tooltip.hideTimer);
    state.tooltip.hideTimer = null;
  }

  function scheduleHideTooltip(delayMs = 220) {
    // Never postpone an already scheduled close, otherwise roaming the subtitle
    // or transcript keeps the card alive forever.
    if (state.tooltip.hideTimer) return;
    state.tooltip.hideTimer = setTimeout(() => {
      state.tooltip.hideTimer = null;
      if (!state.tooltip.pinned) {
        hideTooltip(true);
      }
    }, delayMs);
  }

  function hideTooltip(resumeIfPausedByExt = false) {
    clearTimeout(state.tooltip.hoverIntentTimer);
    clearTooltipHideTimer();

    const wasPhrase = state.tooltip.mode === 'phrase';
    const wasPausedByHover = state.tooltip.pausedByHover;
    const wasPausedByClick = state.tooltip.pausedByClick;

    if (wasPhrase) {
      clearPhraseSelection();
    }

    state.tooltip.visible = false;
    state.tooltip.pinned = false;
    state.tooltip.mode = 'word';
    state.tooltip.pausedByHover = false;
    state.tooltip.pausedByClick = false;
    state.tooltip.savedWhileLoading = false;
    state.tooltip.lookupSeq += 1;
    setActiveWordHighlight(null);

    if (tooltipEl) {
      tooltipEl.classList.add('ytlr-hidden');
    }

    if (resumeIfPausedByExt && videoEl && videoEl.paused && (wasPausedByHover || wasPausedByClick)) {
      videoEl.play().catch(() => {});
    }
  }

  async function toggleSaveCurrentWord() {
    const word = state.tooltip.word?.toLowerCase();
    if (!word) return;

    const isLoading = !state.tooltip.entry;
    const willSave = !state.savedWords.has(word);

    if (willSave) {
      state.savedWords.add(word);
      state.tooltip.savedWhileLoading = isLoading;
    } else {
      state.savedWords.delete(word);
      state.tooltip.savedWhileLoading = false;
    }

    refreshSavedWordMarks();
    if (state.tooltip.visible) {
      renderTooltipContent(isLoading, state.tooltip.entry);
      positionTooltip(state.tooltip.anchorEl);
    }

    if (willSave) {
      const entry = state.tooltip.entry;
      await sendRuntimeMessage({
        type: 'SAVE_VOCAB',
        item: {
          word,
          phonetic: entry?.phonetic || '',
          romaji: currentLang() === 'ja' ? getJapaneseRomaji(entry) : '',
          chineseSummary: entry?.chineseSummary || '',
          context: state.tooltip.context || ''
        }
      });
    } else {
      await sendRuntimeMessage({ type: 'REMOVE_VOCAB', word });
    }
  }

  const savedUnderlineMetrics = new Map();

  // Baseline position of the word spans, used to place a connected phrase underline
  // exactly where the CSS text-decoration underline of a single saved word sits.
  function getSavedUnderlineMetrics(el) {
    const style = window.getComputedStyle(el);
    const key = `${style.fontFamily}|${style.fontSize}|${style.fontWeight}|${style.lineHeight}`;
    const cached = savedUnderlineMetrics.get(key);
    if (cached) return cached;

    const fontSize = parseFloat(style.fontSize) || 16;
    const lineHeight =
      style.lineHeight === 'normal'
        ? fontSize * 1.2
        : parseFloat(style.lineHeight) || fontSize * 1.2;
    let ascent = fontSize * 0.8;
    let descent = fontSize * 0.2;
    try {
      const ctx = document.createElement('canvas').getContext('2d');
      if (ctx) {
        ctx.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
        const measured = ctx.measureText('Hg');
        ascent = measured.fontBoundingBoxAscent || measured.actualBoundingBoxAscent || ascent;
        descent = measured.fontBoundingBoxDescent || measured.actualBoundingBoxDescent || descent;
      }
    } catch (_err) {
      // Fall back to the approximate ascent/descent above.
    }

    // Inline-word boxes are line-height tall; center the font box in that leading and
    // add the CSS text-underline-offset (4px) used by .ytlr-word-saved.
    const halfLeading = Math.max(0, (lineHeight - (ascent + descent)) / 2);
    const metrics = { baseline: halfLeading + ascent, offset: 4, thickness: 2 };
    savedUnderlineMetrics.set(key, metrics);
    return metrics;
  }

  function drawSavedPhraseUnderlines(container, coveredEls) {
    if (!container || coveredEls.length === 0) return;
    const containerRect = container.getBoundingClientRect();
    const originX = containerRect.left + (container.clientLeft || 0);
    const originY = containerRect.top + (container.clientTop || 0);
    const lines = new Map();

    coveredEls.forEach((el) => {
      if (!el.isConnected) return;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 && rect.height <= 0) return;
      const metrics = getSavedUnderlineMetrics(el);
      const key = Math.round(rect.top);
      const underlineTop = rect.top + metrics.baseline + metrics.offset;
      const bounds = lines.get(key);
      if (!bounds) {
        lines.set(key, { left: rect.left, right: rect.right, top: underlineTop });
      } else {
        bounds.left = Math.min(bounds.left, rect.left);
        bounds.right = Math.max(bounds.right, rect.right);
      }
    });

    lines.forEach(({ left, right, top }) => {
      const line = document.createElement('div');
      line.className = 'ytlr-saved-underline';
      line.style.left = `${left - originX}px`;
      line.style.top = `${top - originY}px`;
      line.style.width = `${Math.max(0, right - left)}px`;
      container.appendChild(line);
    });
  }

  function refreshSavedWordMarks() {
    // Saved phrases (multi-word vocab keys) normally never match a single token, so
    // resolve them into connected runs over the words of each rendered cue.
    const phraseLists = getSavedPhraseWordLists(state.savedWords, currentLang());
    const phraseWordEls = new Set();

    // Rebuild connected underline elements from scratch; they are empty absolute
    // divs, so removing/adding them never touches the selectable word spans.
    document.querySelectorAll('.ytlr-saved-underline').forEach((el) => el.remove());

    if (phraseLists.length > 0) {
      const containers = new Set();
      document.querySelectorAll('.ytlr-word').forEach((el) => {
        const container = el.closest('.ytlr-sub-en, .ytlr-cue-en');
        if (container) containers.add(container);
      });
      containers.forEach((container) => {
        const wordEls = Array.from(container.querySelectorAll('.ytlr-word'));
        const runs = collectPhraseWordRuns(
          wordEls.map((node) => node.dataset.word || ''),
          phraseLists
        );
        runs.forEach((run) => {
          const covered = run.map((index) => wordEls[index]);
          covered.forEach((el) => phraseWordEls.add(el));
          drawSavedPhraseUnderlines(container, covered);
        });
      });
    }

    document.querySelectorAll('.ytlr-word').forEach((el) => {
      const word = el.dataset.word;
      const isSavedWord = Boolean(word && state.savedWords.has(word));
      // Words covered by a saved phrase are underlined by the connected run instead.
      el.classList.toggle('ytlr-word-saved', isSavedWord && !phraseWordEls.has(el));
    });
  }

  function attachWordDelegation(container) {
    if (!container || container.dataset.ytlrWordBound) return;
    container.dataset.ytlrWordBound = '1';

    container.addEventListener('mouseover', (e) => {
      if (!state.settings?.enabled) return;
      if (state.settings.triggerMode === 'click') return;
      const currentSelection = window.getSelection();
      if (currentSelection && !currentSelection.isCollapsed) return;

      const wordEl = e.target?.closest?.('.ytlr-word');
      if (!wordEl || wordEl.contains(e.relatedTarget)) return;

      clearTimeout(state.tooltip.hoverIntentTimer);

      // While a phrase card is open, words under the selection only keep the
      // card alive; they must not swap it for a single-word card. Once the
      // pointer leaves the selected phrase the card (and its highlight) goes.
      if (state.tooltip.visible && state.tooltip.mode === 'phrase') {
        if (isPointerInsidePhraseCard(e.clientX, e.clientY)) {
          clearTooltipHideTimer();
        } else {
          scheduleHideTooltip(220);
        }
        return;
      }

      clearTooltipHideTimer();

      if (state.tooltip.pinned && state.tooltip.anchorEl === wordEl) return;

      state.tooltip.hoverIntentTimer = setTimeout(() => {
        if (!wordEl.isConnected) return;
        const selection = window.getSelection();
        if (selection && !selection.isCollapsed) return;
        showWordTooltip(wordEl, {
          pinned: false,
          pronounce: state.settings.autoPronounceOnHover !== false
        });
      }, 135);
    });

    container.addEventListener('mouseout', (e) => {
      const wordEl = e.target?.closest?.('.ytlr-word');
      if (!wordEl || wordEl.contains(e.relatedTarget)) return;
      clearTimeout(state.tooltip.hoverIntentTimer);

      if (state.tooltip.visible && state.tooltip.mode === 'phrase') {
        if (!isPointerInsidePhraseCard(e.clientX, e.clientY)) {
          scheduleHideTooltip(220);
        }
        return;
      }

      if (!state.tooltip.pinned) {
        scheduleHideTooltip(220);
      }
    });

    container.addEventListener('click', (e) => {
      if (!state.settings?.enabled) return;
      const currentSelection = window.getSelection();
      if (currentSelection && !currentSelection.isCollapsed) return;
      const wordEl = e.target?.closest?.('.ytlr-word');
      if (!wordEl) return;
      e.preventDefault();
      e.stopPropagation();
      clearTimeout(state.tooltip.hoverIntentTimer);
      showWordTooltip(wordEl, {
        pinned: true,
        pronounce: true
      });
    });

    ['mousedown', 'mouseup', 'dblclick'].forEach((evt) => {
      container.addEventListener(evt, (e) => {
        if (e.target?.closest?.('.ytlr-word')) {
          e.stopPropagation();
        }
      });
    });
  }

  // ==================== Player Overlay ====================
  function clamp(val, min, max) {
    return Math.min(max, Math.max(min, val));
  }

  function getOverlayBounds() {
    if (!playerEl || !overlayEl) return null;
    const playerRect = playerEl.getBoundingClientRect();
    const overlayRect = overlayEl.getBoundingClientRect();
    if (playerRect.width < 40 || playerRect.height < 40) return null;
    if (overlayRect.width <= 0 || overlayRect.height <= 0) return null;

    const minX = Math.min(OVERLAY_MARGIN, Math.max(0, (playerRect.width - overlayRect.width) / 2));
    const maxX = Math.max(minX, playerRect.width - overlayRect.width - minX);
    const minY = Math.min(OVERLAY_MARGIN, Math.max(0, (playerRect.height - overlayRect.height) / 2));
    const maxY = Math.max(minY, playerRect.height - overlayRect.height - minY);

    return {
      playerRect,
      overlayRect,
      minX,
      maxX,
      minY,
      maxY
    };
  }

  function updateOverlayActionsPlacement(x, y, playerRect, overlayRect) {
    if (!overlayEl) return;
    const actionsEl = overlayBoxEl?.querySelector('.ytlr-overlay-actions');
    const actionsWidth = actionsEl?.offsetWidth || 280;
    const actionsHeight = actionsEl?.offsetHeight || 30;
    overlayEl.classList.toggle('ytlr-actions-below', y < actionsHeight + OVERLAY_MARGIN);
    const wouldOverflowLeft = x + overlayRect.width - 6 - actionsWidth < OVERLAY_MARGIN;
    const fitsIfAlignedLeft = x + 6 + actionsWidth <= playerRect.width - OVERLAY_MARGIN;
    overlayEl.classList.toggle('ytlr-actions-align-left', wouldOverflowLeft && fitsIfAlignedLeft);
  }

  function setOverlayCustomCoords(x, y, bounds) {
    if (!overlayEl || !bounds) return null;
    const clampedX = Math.round(clamp(x, bounds.minX, bounds.maxX));
    const clampedY = Math.round(clamp(y, bounds.minY, bounds.maxY));
    overlayEl.classList.add('ytlr-custom-pos');
    overlayEl.style.transform = `translate3d(${clampedX}px, ${clampedY}px, 0)`;
    updateOverlayActionsPlacement(clampedX, clampedY, bounds.playerRect, bounds.overlayRect);
    return { x: clampedX, y: clampedY };
  }

  function applyOverlayPosition() {
    if (!overlayEl || !playerEl) return;

    const pos = state.settings?.subtitlePosition;
    const resetBtn = overlayBoxEl?.querySelector('.ytlr-mini-reset');
    if (resetBtn) {
      resetBtn.classList.toggle('ytlr-hidden', !pos);
    }

    if (dragState.active && dragState.moved) {
      if (overlayEl.classList.contains('ytlr-hidden')) return;
      const bounds = getOverlayBounds();
      if (!bounds) return;
      const applied = setOverlayCustomCoords(dragState.currentX, dragState.currentY, bounds);
      if (applied) {
        dragState.currentX = applied.x;
        dragState.currentY = applied.y;
      }
      return;
    }

    if (!pos) {
      overlayEl.classList.remove('ytlr-custom-pos', 'ytlr-actions-below', 'ytlr-actions-align-left');
      overlayEl.style.transform = '';
      return;
    }

    overlayEl.classList.add('ytlr-custom-pos');
    if (overlayEl.classList.contains('ytlr-hidden')) return;

    const bounds = getOverlayBounds();
    if (!bounds) return;

    const availW = bounds.maxX - bounds.minX;
    const availH = bounds.maxY - bounds.minY;
    const targetX = availW > 0 ? bounds.minX + pos.x * availW : bounds.minX;
    const targetY = availH > 0 ? bounds.minY + pos.y * availH : bounds.maxY;
    setOverlayCustomCoords(targetX, targetY, bounds);
  }

  function scheduleOverlayReposition() {
    if (overlayPosRaf) return;
    overlayPosRaf = requestAnimationFrame(() => {
      overlayPosRaf = 0;
      applyOverlayPosition();
      // Rewrap after a player/overlay resize changes line breaks: keep saved phrase
      // underlines anchored to the words they cover.
      refreshSavedWordMarks();
      if (
        state.tooltip.visible &&
        (state.tooltip.pinned || state.tooltip.mode === 'phrase') &&
        state.tooltip.anchorEl
      ) {
        positionTooltip(state.tooltip.anchorEl);
      }
    });
  }

  function saveSubtitlePosition(pos) {
    const normalized = pos ? normalizeSubtitlePosition(pos) : null;
    if (state.settings) {
      state.settings = Object.assign({}, state.settings, { subtitlePosition: normalized });
    }
    applyOverlayPosition();
    saveSettings({ subtitlePosition: normalized }).then((next) => {
      state.settings = next;
    });
  }

  function resetSubtitlePosition() {
    saveSubtitlePosition(null);
    if (state.tooltip.visible && state.tooltip.anchorEl) {
      positionTooltip(state.tooltip.anchorEl);
    }
  }

  function clearSuppressClickTimer() {
    if (dragState.suppressClickTimer) {
      clearTimeout(dragState.suppressClickTimer);
      dragState.suppressClickTimer = null;
    }
  }

  function cleanupDragListeners() {
    window.removeEventListener('pointermove', onOverlayPointerMove, true);
    window.removeEventListener('pointerup', onOverlayPointerUp, true);
    window.removeEventListener('pointercancel', onOverlayPointerCancel, true);
    window.removeEventListener('blur', onOverlayPointerCancel);
    document.documentElement.classList.remove('ytlr-is-dragging');
    overlayEl?.classList.remove('ytlr-dragging');
  }

  function beginOverlayDragVisuals() {
    if (!overlayEl || !playerEl) return;
    dragState.moved = true;
    clearTimeout(state.tooltip.hoverIntentTimer);
    if (state.tooltip.visible && (!state.tooltip.pinned || state.tooltip.mode === 'phrase')) {
      hideTooltip(false);
    }
    try {
      window.getSelection()?.removeAllRanges();
    } catch (_err) {}

    document.documentElement.classList.add('ytlr-is-dragging');
    overlayEl.classList.add('ytlr-dragging', 'ytlr-custom-pos');
  }

  function onOverlayPointerDown(e) {
    if (!state.settings?.enabled || !overlayEl || !playerEl) return;
    if (e.button !== 0 || e.isPrimary === false) return;
    if (e.altKey) return;

    const isDragHandle = Boolean(e.target?.closest?.('.ytlr-mini-drag'));
    if (!isDragHandle) return;

    e.stopPropagation();

    const bounds = getOverlayBounds();
    if (!bounds) return;

    dragState.active = true;
    dragState.moved = false;
    dragState.pointerId = e.pointerId;
    dragState.startClientX = e.clientX;
    dragState.startClientY = e.clientY;
    dragState.baseX = bounds.overlayRect.left - bounds.playerRect.left;
    dragState.baseY = bounds.overlayRect.top - bounds.playerRect.top;
    dragState.currentX = dragState.baseX;
    dragState.currentY = dragState.baseY;
    dragState.immediate = isDragHandle;

    window.addEventListener('pointermove', onOverlayPointerMove, true);
    window.addEventListener('pointerup', onOverlayPointerUp, true);
    window.addEventListener('pointercancel', onOverlayPointerCancel, true);
    window.addEventListener('blur', onOverlayPointerCancel);
  }

  function onOverlayPointerMove(e) {
    if (!dragState.active) return;
    if (dragState.pointerId !== null && e.pointerId !== dragState.pointerId) return;

    const dx = e.clientX - dragState.startClientX;
    const dy = e.clientY - dragState.startClientY;

    if (!dragState.moved) {
      const threshold = dragState.immediate ? 2 : DRAG_THRESHOLD_PX;
      if (Math.hypot(dx, dy) < threshold) return;
      beginOverlayDragVisuals();
    }

    const bounds = getOverlayBounds();
    if (!bounds) return;

    const applied = setOverlayCustomCoords(dragState.baseX + dx, dragState.baseY + dy, bounds);
    if (applied) {
      dragState.currentX = applied.x;
      dragState.currentY = applied.y;
    }

    if (state.tooltip.visible && state.tooltip.pinned && state.tooltip.anchorEl) {
      positionTooltip(state.tooltip.anchorEl);
    }
  }

  function finishOverlayDrag(commitPosition) {
    if (!dragState.active) return;
    const didMove = dragState.moved;
    const finalX = dragState.currentX;
    const finalY = dragState.currentY;

    dragState.active = false;
    dragState.moved = false;
    dragState.pointerId = null;
    cleanupDragListeners();

    if (didMove) {
      dragState.suppressClick = true;
      clearSuppressClickTimer();
      dragState.suppressClickTimer = setTimeout(() => {
        dragState.suppressClick = false;
        dragState.suppressClickTimer = null;
      }, 80);

      if (commitPosition) {
        const bounds = getOverlayBounds();
        if (bounds) {
          const availW = bounds.maxX - bounds.minX;
          const availH = bounds.maxY - bounds.minY;
          const xRatio = availW > 0 ? clamp((finalX - bounds.minX) / availW, 0, 1) : 0.5;
          const yRatio = availH > 0 ? clamp((finalY - bounds.minY) / availH, 0, 1) : 1;
          saveSubtitlePosition({ x: xRatio, y: yRatio });
        }
      } else {
        applyOverlayPosition();
      }

      syncSubtitle();

      if (state.tooltip.visible && state.tooltip.pinned && state.tooltip.anchorEl) {
        positionTooltip(state.tooltip.anchorEl);
      }
    }
  }

  function onOverlayPointerUp(e) {
    if (!dragState.active) return;
    if (dragState.pointerId !== null && e.pointerId !== dragState.pointerId) return;
    if (dragState.moved) {
      e.stopPropagation();
    }
    finishOverlayDrag(true);
  }

  function onOverlayPointerCancel(e) {
    if (!dragState.active) return;
    if (e?.pointerId !== undefined && dragState.pointerId !== null && e.pointerId !== dragState.pointerId) return;
    finishOverlayDrag(false);
  }

  function buildOverlay() {
    if (!playerEl) return;
    if (!overlayEl) {
      overlayEl = document.createElement('div');
      overlayEl.className = 'ytlr-overlay ytlr-hidden';

      overlayBoxEl = document.createElement('div');
      overlayBoxEl.className = 'ytlr-overlay-box';

      // Quick floating mini-actions above overlay
      const actions = document.createElement('div');
      actions.className = 'ytlr-overlay-actions';

      const dragBtn = document.createElement('button');
      dragBtn.type = 'button';
      dragBtn.className = 'ytlr-mini-btn ytlr-mini-drag';
      dragBtn.textContent = '⋮⋮ 拖动';
      dragBtn.title = '按住拖动字幕位置（双击恢复默认）';
      dragBtn.addEventListener('click', (e) => e.stopPropagation());
      dragBtn.addEventListener('dblclick', (e) => {
        e.stopPropagation();
        resetSubtitlePosition();
      });

      const cnBtn = document.createElement('button');
      cnBtn.type = 'button';
      cnBtn.className = 'ytlr-mini-btn ytlr-mini-cn';
      cnBtn.textContent = '中译';
      cnBtn.title = '切换双语整句翻译';
      cnBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        toggleSetting('showLineTranslation');
      });

      const pauseBtn = document.createElement('button');
      pauseBtn.type = 'button';
      pauseBtn.className = 'ytlr-mini-btn ytlr-mini-pause';
      pauseBtn.textContent = '悬停暂停';
      pauseBtn.title = '悬停查词时自动暂停视频';
      pauseBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        toggleSetting('autoPauseOnHover');
      });

      const sbBtn = document.createElement('button');
      sbBtn.type = 'button';
      sbBtn.className = 'ytlr-mini-btn ytlr-mini-sb';
      sbBtn.textContent = '字幕列表';
      sbBtn.title = '显示/隐藏右侧字幕栏';
      sbBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (document.fullscreenElement) {
          toggleFullscreenSidebar();
        } else {
          toggleSetting('showSidebar');
        }
      });

      const resetBtn = document.createElement('button');
      resetBtn.type = 'button';
      resetBtn.className = 'ytlr-mini-btn ytlr-mini-reset ytlr-hidden';
      resetBtn.textContent = '复位';
      resetBtn.title = '恢复默认字幕位置';
      resetBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        resetSubtitlePosition();
      });

      actions.appendChild(dragBtn);
      actions.appendChild(cnBtn);
      actions.appendChild(pauseBtn);
      actions.appendChild(sbBtn);
      actions.appendChild(resetBtn);
      overlayBoxEl.appendChild(actions);

      overlayEnEl = document.createElement('div');
      overlayEnEl.className = 'ytlr-sub-en';

      overlayCnEl = document.createElement('div');
      overlayCnEl.className = 'ytlr-sub-cn ytlr-hidden';

      overlayBoxEl.appendChild(overlayEnEl);
      overlayBoxEl.appendChild(overlayCnEl);
      overlayEl.appendChild(overlayBoxEl);

      overlayBoxEl.addEventListener(
        'mousedown',
        (e) => {
          if (e.button !== 0 || e.altKey || !state.settings?.enabled) return;
          if (!e.target?.closest?.('.ytlr-mini-drag')) return;
          e.preventDefault();
        },
        true
      );
      overlayBoxEl.addEventListener('pointerdown', onOverlayPointerDown);

      ['click', 'mousedown', 'mouseup', 'dblclick', 'pointerdown', 'pointerup'].forEach((evt) => {
        overlayBoxEl.addEventListener(evt, (e) => e.stopPropagation());
      });

      attachWordDelegation(overlayEnEl);

      if (overlayResizeObserver) overlayResizeObserver.disconnect();
      if (typeof ResizeObserver !== 'undefined') {
        overlayResizeObserver = new ResizeObserver(() => scheduleOverlayReposition());
        overlayResizeObserver.observe(overlayEl);
      }
    }

    if (overlayEl.parentElement !== playerEl) {
      playerEl.appendChild(overlayEl);
    }
    applySettingsToUI();
  }

  function ensurePlayerControlButton() {
    if (!playerEl) return;
    const rightControls = playerEl.querySelector('.ytp-right-controls');
    if (!rightControls) return;

    if (!playerBtnEl) {
      playerBtnEl = document.createElement('button');
      playerBtnEl.type = 'button';
      playerBtnEl.className = 'ytp-button ytlr-player-btn';
      playerBtnEl.title = 'YouTube Language Reactor (开关互动字幕)';

      const badge = document.createElement('span');
      badge.className = 'ytlr-player-badge';
      badge.textContent = 'LR';
      playerBtnEl.appendChild(badge);

      playerBtnEl.addEventListener('click', (e) => {
        e.stopPropagation();
        toggleSetting('enabled');
      });
    }

    if (playerBtnEl.parentElement !== rightControls) {
      rightControls.insertBefore(playerBtnEl, rightControls.firstChild);
    }
    updatePlayerBtnState();
  }

  function updatePlayerBtnState() {
    if (!playerBtnEl) return;
    playerBtnEl.classList.toggle('ytlr-btn-on', Boolean(state.settings?.enabled));
  }

  // ==================== AI Subtitles (Gemini) ====================
  const AI_PART_MS = AI.PART_MS;
  const AI_SHOW_AHEAD_MS = 10 * 60_000;
  const AI_RETRY_WAITS_MS = [30_000, 60_000, 120_000];

  function delayMs(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function getVideoDurationMs() {
    const duration = Number(videoEl?.duration);
    return Number.isFinite(duration) && duration > 0 ? Math.round(duration * 1000) : null;
  }

  function getCurrentPositionMs() {
    return Math.max(0, Math.round((Number(videoEl?.currentTime) || 0) * 1000));
  }

  function aiCues(track) {
    return AI.mergeCues(track);
  }

  function stopAiSubtitles() {
    state.aiRunToken += 1;
    state.aiWorking = false;
    state.aiRetryNote = '';
    if (state.aiRequestId) {
      const requestId = state.aiRequestId;
      state.aiRequestId = '';
      sendRuntimeMessage({ type: 'AI_SUBTITLE_CANCEL', requestId });
    }
  }

  function applyAiKeyConfigured(configured) {
    const changed = configured !== state.aiKeyConfigured;
    state.aiKeyConfigured = configured;
    const wasKeyProblem = state.aiProblem === 'NO_KEY' || state.aiProblem === 'INVALID_KEY';
    if (configured && wasKeyProblem) {
      state.aiProblem = null;
      state.aiProblemDetail = '';
      if (state.cues.length === 0) renderSidebarCueList();
      updateAiStatusText();
    }
    renderAiPanel();
    if (configured && changed && wasKeyProblem && state.aiEligible && state.cues.length === 0 && !state.aiWorking) {
      startAiSubtitles({ userChosen: true });
    }
  }

  async function refreshAiKeyStatus() {
    const res = await sendRuntimeMessage({ type: 'AI_KEY_GET_STATUS' });
    if (!res?.ok) return;
    applyAiKeyConfigured(Boolean(res.configured));
  }

  function updateAiProgress(track, endMs) {
    const doneCount = Object.keys(track?.parts || {}).length;
    const made = doneCount * AI_PART_MS;
    state.aiProgress = {
      doneMs: endMs != null ? Math.min(made, endMs) : made,
      totalMs: endMs != null ? endMs : null
    };
  }

  function updateAiStatusText() {
    if (!sidebarStatusEl) return;
    if (state.aiSelected && state.cues.length > 0) {
      const label = currentLang() === 'ja' ? '日本語' : currentLang() === 'ko' ? '한국어' : 'English';
      let suffix = '';
      if (state.aiWorking) suffix = ' · 生成中';
      else if (state.aiProblem) suffix = ' · 部分未完成';
      else if (state.aiTrack && !state.aiTrack.complete) suffix = ' · 未完成';
      sidebarStatusEl.textContent = `${label} (AI 字幕) · ${state.cues.length} 句${suffix}`;
    } else if (state.aiWorking) {
      sidebarStatusEl.textContent = 'AI 正在生成字幕…';
    } else if (state.aiProblem) {
      sidebarStatusEl.textContent = 'AI 字幕生成失败';
    } else if (state.aiEligible && state.cues.length === 0) {
      sidebarStatusEl.textContent = `${missingTrackLabel()}（可使用 AI 生成字幕）`;
    }
  }

  function showAiTrackCues(track, { userChosen = true } = {}) {
    if (!track || track.videoId !== state.videoId) return;
    const lang = AI.normalizeLang(track.language);
    const pref = preferredLang();
    if (!lang || (pref && pref !== lang)) return;
    const previousLang = state.lang;
    state.aiSelected = true;
    if (userChosen) state.aiUserChosen = true;
    state.domFallbackText = '';
    if (previousLang !== lang) {
      state.lang = lang;
      state.lineTranslations.clear();
      state.pendingLineTranslations.clear();
      state.lastRenderedOverlayText = null;
      applyLanguageLabels(lang);
    }
    const cues = aiCues(track);
    state.cues = cues.length > 0 ? buildCueTimeline(cues) : [];
    state.activeCueIndex = -1;
    updateTrackSelector();
    updateNativeCaptionHiding();
    renderSidebarCueList();
    syncSubtitle();
    updateAiStatusText();
    renderAiPanel();
  }

  function applyAiTrack(track, { userChosen = true, resume = true } = {}) {
    if (!track || track.videoId !== state.videoId) return;
    const lang = AI.normalizeLang(track.language);
    const pref = preferredLang();
    if (!lang) return;
    if (pref && pref !== lang) {
      state.aiSelected = false;
      state.aiUserChosen = false;
      state.aiProblem = 'LANG_MISMATCH';
      state.aiProblemDetail = lang;
      updateAiStatusText();
      renderAiPanel();
      return;
    }
    showAiTrackCues(track, { userChosen });
    if (resume && !track.complete && !state.aiWorking) startAiSubtitles({ userChosen });
  }

  function finishAiFailure(problem, detail) {
    state.aiWorking = false;
    state.aiRequestId = '';
    state.aiRetryNote = '';
    state.aiProblem = problem;
    state.aiProblemDetail = detail || '';
    if (state.cues.length === 0) {
      state.aiSelected = false;
      state.aiUserChosen = false;
      updateTrackSelector();
      updateNativeCaptionHiding();
      renderSidebarCueList();
    }
    updateAiStatusText();
    renderAiPanel();
  }

  function maybeShowSavedAiTrack() {
    const track = state.aiTrack;
    if (!state.aiEligible || state.aiSelected || !track || state.videoId !== track.videoId) return false;
    if (state.cues.length > 0 || state.domFallbackText) return false;
    const lang = AI.normalizeLang(track.language);
    const pref = preferredLang();
    if (!lang || (pref && pref !== lang)) return false;
    if (aiCues(track).length === 0) return false;
    showAiTrackCues(track, { userChosen: false });
    if (!track.complete && !state.aiWorking) startAiSubtitles({ userChosen: false });
    return true;
  }

  function markAiEligible() {
    if (!state.videoId) return;
    state.aiEligible = true;
    if (!maybeShowSavedAiTrack()) {
      if (!state.aiSelected && state.cues.length === 0) renderSidebarCueList();
      renderAiPanel();
    }
    refreshAiKeyStatus();
  }

  async function loadSavedAiTrack(videoId) {
    const res = await sendRuntimeMessage({ type: 'AI_SUBTITLE_GET', videoId });
    if (state.videoId !== videoId || state.aiWorking || state.aiSelected) return;
    const track = res?.ok && res.track && res.track.videoId === videoId ? res.track : null;
    const lang = track ? AI.normalizeLang(track.language) : '';
    state.aiTrack = track && lang ? { ...track, language: lang } : null;
    updateTrackSelector();
    if (!maybeShowSavedAiTrack()) {
      if (state.aiEligible && state.cues.length === 0) renderSidebarCueList();
      renderAiPanel();
    }
  }

  async function startAiSubtitles({ userChosen = true } = {}) {
    if (!state.videoId || state.aiWorking) return;
    const videoId = state.videoId;
    const runToken = ++state.aiRunToken;
    if (userChosen) state.aiUserChosen = true;
    state.aiWorking = true;
    state.aiProblem = null;
    state.aiProblemDetail = '';
    state.aiRetryNote = '';
    state.aiSelected = true;
    renderAiPanel();
    updateAiStatusText();

    try {
      let track = state.aiTrack && state.aiTrack.videoId === videoId ? state.aiTrack : null;
      if (!track) {
        const res = await sendRuntimeMessage({ type: 'AI_SUBTITLE_GET', videoId });
        if (state.videoId !== videoId || state.aiRunToken !== runToken) return;
        track =
          res?.ok && res.track && res.track.videoId === videoId
            ? { ...res.track, language: AI.normalizeLang(res.track.language) }
            : null;
      }
      if (!track) track = { videoId, language: '', parts: {}, endMs: null, complete: false };
      const pref = preferredLang();
      const existingLang = AI.normalizeLang(track.language);
      if (existingLang) {
        track.language = existingLang;
        if (pref && pref !== existingLang) {
          finishAiFailure('LANG_MISMATCH', existingLang);
          return;
        }
      }
      if (track.complete) {
        if (aiCues(track).length > 0) {
          state.aiTrack = track;
          state.aiWorking = false;
          showAiTrackCues(track, { userChosen });
          return;
        }
        // A saved empty "no speech" result can be tried again after a new tap.
        track = { videoId, language: track.language || '', parts: {}, endMs: getVideoDurationMs(), complete: false };
      }

      state.aiTrack = track;
      let endMs = Number.isFinite(track.endMs) && track.endMs >= 0 ? track.endMs : getVideoDurationMs();
      if (endMs != null) track.endMs = endMs;
      const firstBase = AI.partStart(getCurrentPositionMs());
      const first = endMs != null && firstBase >= endMs ? 0 : firstBase;

      updateAiProgress(track, endMs);
      let retryIndex = 0;
      let showingCues = aiCues(track).length > 0;
      if (showingCues) {
        showAiTrackCues(track, { userChosen });
      } else {
        renderSidebarCueList();
        updateAiStatusText();
        renderAiPanel();
      }

      while (state.videoId === videoId && state.aiRunToken === runToken && state.aiSelected) {
        const done = new Set(
          Object.keys(track.parts || {})
            .map(Number)
            .filter(Number.isFinite)
        );
        const start = AI.nextPart(first, done, endMs);
        if (start == null) break;
        updateAiProgress(track, endMs);
        renderAiPanel();
        const requestId = `ai-${videoId}-${start}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        state.aiRequestId = requestId;
        const res = await sendRuntimeMessage({
          type: 'AI_SUBTITLE_PART',
          requestId,
          videoId,
          startMs: start,
          endMs: start + AI_PART_MS
        });
        if (state.aiRequestId === requestId) state.aiRequestId = '';
        if (state.videoId !== videoId || state.aiRunToken !== runToken) return;
        if (!res || !res.ok) {
          const problem = res?.problem || 'FAILED';
          if (problem === 'CANCELLED') return;
          if (
            showingCues &&
            (problem === 'LIMIT' || problem === 'BUSY' || problem === 'NETWORK') &&
            retryIndex < AI_RETRY_WAITS_MS.length
          ) {
            const waitMs = AI_RETRY_WAITS_MS[retryIndex++];
            state.aiRetryNote = `${Math.round(waitMs / 1000)} 秒后重试`;
            renderAiPanel();
            await delayMs(waitMs);
            if (state.videoId !== videoId || state.aiRunToken !== runToken) return;
            state.aiRetryNote = '';
            continue;
          }
          finishAiFailure(problem, res?.detail || '');
          return;
        }
        retryIndex = 0;
        state.aiRetryNote = '';
        if (res.kind === 'pastEnd') {
          endMs = start;
          track.endMs = start;
          state.aiTrack = { ...track };
        } else if (res.kind === 'written') {
          const lang = AI.normalizeLang(res.language);
          if (!lang) {
            finishAiFailure('UNSUPPORTED_LANG', res.rawLanguage || res.language || '');
            return;
          }
          if (pref && pref !== lang) {
            finishAiFailure('LANG_MISMATCH', lang);
            return;
          }
          if (!track.language) track.language = lang;
          track.parts = Object.assign({}, track.parts, {
            [String(start)]: Array.isArray(res.cues) ? res.cues : []
          });
          track.endMs = endMs != null ? endMs : track.endMs != null ? track.endMs : null;
          track = { ...track, updatedAt: Date.now() };
          state.aiTrack = track;
          await sendRuntimeMessage({ type: 'AI_SUBTITLE_SAVE', videoId, track });
          if (state.videoId !== videoId || state.aiRunToken !== runToken) return;
          const nowHasCues = aiCues(track).length > 0;
          if (!showingCues && nowHasCues) {
            showingCues = true;
            showAiTrackCues(track, { userChosen });
          } else if (showingCues && start <= getCurrentPositionMs() + AI_SHOW_AHEAD_MS) {
            showAiTrackCues(track, { userChosen });
          } else {
            updateTrackSelector();
            updateAiStatusText();
            renderAiPanel();
          }
        }
      }
      if (state.videoId !== videoId || state.aiRunToken !== runToken) return;
      if (!state.aiSelected) return;
      track.complete = true;
      track.endMs = endMs != null ? endMs : track.endMs != null ? track.endMs : null;
      state.aiTrack = track;
      state.aiWorking = false;
      state.aiRequestId = '';
      state.aiRetryNote = '';
      await sendRuntimeMessage({ type: 'AI_SUBTITLE_SAVE', videoId, track });
      if (state.videoId !== videoId || state.aiRunToken !== runToken) return;
      if (aiCues(track).length === 0) {
        finishAiFailure('NO_SPEECH', '');
        return;
      }
      state.aiProblem = null;
      showAiTrackCues(track, { userChosen });
    } catch (error) {
      if (state.videoId === videoId && state.aiRunToken === runToken) {
        console.warn('[YTLR] AI subtitles failed:', error?.message || error);
        finishAiFailure('FAILED', String(error?.message || error));
      }
    }
  }

  function renderAiPanel() {
    if (!aiPanelEl) return;
    const visible =
      Boolean(state.videoId) &&
      (state.aiWorking || Boolean(state.aiProblem) || (state.aiEligible && state.cues.length === 0));
    aiPanelEl.classList.toggle('ytlr-hidden', !visible);
    clearChildren(aiPanelEl);
    if (!visible) return;

    const title = document.createElement('div');
    title.className = 'ytlr-ai-title';
    const text = document.createElement('div');
    text.className = 'ytlr-ai-text';
    const actions = document.createElement('div');
    actions.className = 'ytlr-ai-actions';

    const appendButton = (label, primary, onClick) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `ytlr-ai-btn${primary ? '' : ' ytlr-ai-btn-secondary'}`;
      btn.textContent = label;
      btn.addEventListener('click', onClick);
      actions.appendChild(btn);
    };

    if (state.aiWorking) {
      title.textContent = 'AI 正在生成字幕…';
      const progress = state.aiProgress || { doneMs: 0, totalMs: null };
      text.textContent =
        progress.totalMs != null
          ? `已处理 ${formatTimestamp(progress.doneMs)} / ${formatTimestamp(progress.totalMs)}`
          : `已处理 ${formatTimestamp(progress.doneMs)}`;
      const bar = document.createElement('div');
      bar.className = 'ytlr-ai-bar';
      const fill = document.createElement('i');
      const percent = progress.totalMs
        ? Math.max(2, Math.min(100, (progress.doneMs / progress.totalMs) * 100))
        : 8;
      fill.style.width = `${percent}%`;
      bar.appendChild(fill);
      aiPanelEl.appendChild(title);
      aiPanelEl.appendChild(text);
      aiPanelEl.appendChild(bar);
      if (state.aiRetryNote) {
        const note = document.createElement('div');
        note.className = 'ytlr-ai-note';
        note.textContent = `${state.aiRetryNote}…`;
        aiPanelEl.appendChild(note);
      }
      return;
    }

    if (state.aiProblem) {
      title.textContent = 'AI 字幕生成失败';
      title.classList.add('ytlr-ai-error');
      text.textContent = AI.problemMessage(state.aiProblem, state.aiProblemDetail);
      const problem = state.aiProblem;
      if (problem === 'NO_KEY' || problem === 'INVALID_KEY') {
        appendButton('去填写 API Key', true, () => sendRuntimeMessage({ type: 'OPEN_AI_SETTINGS' }));
      } else if (problem !== 'UNSUPPORTED_LANG' && problem !== 'LANG_MISMATCH') {
        appendButton('重试', true, () => {
          state.aiProblem = null;
          state.aiProblemDetail = '';
          startAiSubtitles({ userChosen: true });
        });
      }
      if (state.cues.length > 0) {
        appendButton('关闭', false, () => {
          state.aiProblem = null;
          state.aiProblemDetail = '';
          updateAiStatusText();
          renderAiPanel();
        });
      }
      aiPanelEl.appendChild(title);
      aiPanelEl.appendChild(text);
      if (actions.childElementCount > 0) aiPanelEl.appendChild(actions);
      const note = document.createElement('div');
      note.className = 'ytlr-ai-note';
      note.textContent = '仅支持英语/日语/韩语视频；只把公开视频链接发给 Google Gemini。';
      aiPanelEl.appendChild(note);
      return;
    }

    // Eligible (no usable YouTube captions) and no AI work yet.
    title.textContent = '用 AI 生成字幕';
    if (!state.aiKeyConfigured) {
      text.textContent =
        '这个视频没有可用的英语/日语/韩语字幕。配置免费的 Gemini API Key 后，AI 可以听视频并写出原文字幕。';
      const hint = document.createElement('div');
      hint.className = 'ytlr-ai-note';
      hint.textContent = '点击浏览器工具栏的插件图标 → 设置 → AI 字幕（Gemini）填写免费 Key。';
      appendButton('去填写 API Key', true, () => sendRuntimeMessage({ type: 'OPEN_AI_SETTINGS' }));
      aiPanelEl.appendChild(title);
      aiPanelEl.appendChild(text);
      aiPanelEl.appendChild(hint);
      aiPanelEl.appendChild(actions);
    } else {
      text.textContent = '这个视频没有可用的英语/日语/韩语字幕。AI 可以听视频并写出原文字幕。';
      appendButton('用 AI 生成字幕', true, () => startAiSubtitles({ userChosen: true }));
      aiPanelEl.appendChild(title);
      aiPanelEl.appendChild(text);
      aiPanelEl.appendChild(actions);
    }
    const note = document.createElement('div');
    note.className = 'ytlr-ai-note';
    note.textContent = '仅支持英语/日语/韩语视频；每 5 分钟一段，只把公开视频链接发给 Google Gemini。';
    aiPanelEl.appendChild(note);
  }

  // ==================== Side Transcript Panel ====================
  function buildSidebar() {
    if (!sidebarEl) {
      sidebarEl = document.createElement('div');
      sidebarEl.className = 'ytlr-sidebar';

      // Header
      const header = document.createElement('div');
      header.className = 'ytlr-sb-header';

      const brand = document.createElement('div');
      brand.className = 'ytlr-sb-brand';

      const logo = document.createElement('span');
      logo.className = 'ytlr-sb-logo';
      logo.textContent = 'LR';

      const titleWrap = document.createElement('div');
      titleWrap.style.minWidth = '0';
      const title = document.createElement('div');
      title.className = 'ytlr-sb-title';
      title.textContent = 'Language Reactor · EN→中';
      sidebarStatusEl = document.createElement('div');
      sidebarStatusEl.className = 'ytlr-sb-status';
      sidebarStatusEl.textContent = '等待加载字幕...';

      titleWrap.appendChild(title);
      titleWrap.appendChild(sidebarStatusEl);
      brand.appendChild(logo);
      brand.appendChild(titleWrap);

      const headerActions = document.createElement('div');
      headerActions.className = 'ytlr-sb-header-actions';

      const reloadBtn = document.createElement('button');
      reloadBtn.type = 'button';
      reloadBtn.className = 'ytlr-sb-btn';
      reloadBtn.textContent = '↻';
      reloadBtn.title = '重新获取字幕';
      reloadBtn.addEventListener('click', () => {
        if (!state.videoId) return;
        if (state.aiSelected || state.aiProblem) {
          if (state.aiWorking) return;
          state.aiProblem = null;
          state.aiProblemDetail = '';
          const track = state.aiTrack && state.aiTrack.videoId === state.videoId ? state.aiTrack : null;
          if (track && aiCues(track).length > 0) {
            showAiTrackCues(track, { userChosen: state.aiUserChosen });
            if (!track.complete) startAiSubtitles({ userChosen: state.aiUserChosen });
          } else {
            startAiSubtitles({ userChosen: true });
          }
          return;
        }
        if (sidebarStatusEl) {
          sidebarStatusEl.textContent =
            requestLang() === 'auto' ? '正在重新检测并获取字幕...' : `正在重新获取${langLabel()}字幕...`;
        }
        postToBridge('REQUEST_SUBTITLES', {
          videoId: state.videoId,
          lang: requestLang(),
          preferredVssId: state.selectedVssId,
          force: true
        });
      });

      const enableBtn = document.createElement('button');
      enableBtn.type = 'button';
      enableBtn.className = 'ytlr-sb-btn ytlr-sb-enable-btn';
      enableBtn.textContent = '已开启';
      enableBtn.addEventListener('click', () => toggleSetting('enabled'));

      const collapseBtn = document.createElement('button');
      collapseBtn.type = 'button';
      collapseBtn.className = 'ytlr-sb-btn ytlr-sb-collapse-btn';
      collapseBtn.textContent = '收起';
      collapseBtn.addEventListener('click', () => {
        state.sidebarCollapsed = !state.sidebarCollapsed;
        sidebarEl.classList.toggle('ytlr-collapsed', state.sidebarCollapsed);
        collapseBtn.textContent = state.sidebarCollapsed ? '展开' : '收起';
      });

      headerActions.appendChild(reloadBtn);
      headerActions.appendChild(enableBtn);
      headerActions.appendChild(collapseBtn);
      header.appendChild(brand);
      header.appendChild(headerActions);
      sidebarEl.appendChild(header);

      // Controls
      const controls = document.createElement('div');
      controls.className = 'ytlr-sb-controls';

      const row1 = document.createElement('div');
      row1.className = 'ytlr-sb-row';

      trackSelectEl = document.createElement('select');
      trackSelectEl.className = 'ytlr-sb-select';
      trackSelectEl.title = '选择字幕轨道';
      trackSelectEl.addEventListener('change', () => {
        const value = trackSelectEl.value;
        if (value === AI_TRACK_VALUE) {
          if (state.aiTrack) applyAiTrack(state.aiTrack, { userChosen: true, resume: true });
          return;
        }
        stopAiSubtitles();
        state.aiSelected = false;
        state.aiUserChosen = false;
        state.aiEligible = false;
        state.aiProblem = null;
        state.aiProblemDetail = '';
        state.selectedVssId = value;
        state.cues = [];
        state.activeCueIndex = -1;
        if (sidebarStatusEl) sidebarStatusEl.textContent = `正在加载${langLabel()}字幕...`;
        updateTrackSelector();
        updateNativeCaptionHiding();
        renderSidebarCueList();
        renderAiPanel();
        postToBridge('REQUEST_SUBTITLES', {
          videoId: state.videoId,
          lang: requestLang(),
          preferredVssId: state.selectedVssId
        });
      });

      searchInputEl = document.createElement('input');
      searchInputEl.type = 'search';
      searchInputEl.className = 'ytlr-sb-search';
      searchInputEl.placeholder = '搜索字幕词句...';
      searchInputEl.addEventListener('input', () => {
        state.searchQuery = searchInputEl.value.trim().toLowerCase();
        renderSidebarCueList();
      });

      row1.appendChild(trackSelectEl);
      row1.appendChild(searchInputEl);

      const row2 = document.createElement('div');
      row2.className = 'ytlr-sb-row';

      const toggles = [
        { key: 'showLineTranslation', label: '中文译文', cls: 'ytlr-sb-cn-btn' },
        { key: 'autoPauseOnHover', label: '悬停暂停', cls: 'ytlr-sb-pause-btn' },
        { key: 'autoPronounceOnHover', label: '悬停发音', cls: 'ytlr-sb-pron-btn' },
        { key: 'autoScrollSidebar', label: '自动跟随', cls: 'ytlr-sb-scroll-btn' }
      ];

      for (const t of toggles) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `ytlr-sb-btn ${t.cls}`;
        btn.textContent = t.label;
        btn.addEventListener('click', () => toggleSetting(t.key));
        row2.appendChild(btn);
      }

      controls.appendChild(row1);
      controls.appendChild(row2);
      sidebarEl.appendChild(controls);

      aiPanelEl = document.createElement('div');
      aiPanelEl.className = 'ytlr-ai-panel ytlr-hidden';
      sidebarEl.appendChild(aiPanelEl);

      // Cue List
      cueListEl = document.createElement('div');
      cueListEl.className = 'ytlr-cue-list';
      cueListEl.addEventListener(
        'wheel',
        () => {
          state.manualScrollUntil = Date.now() + 4500;
        },
        { passive: true }
      );
      attachWordDelegation(cueListEl);
      sidebarEl.appendChild(cueListEl);
      renderAiPanel();
    }

    mountSidebarIntoSecondary();
    applySettingsToUI();
  }

  function isFullscreenSidebarVisible() {
    return Boolean(
      state.fullscreenSidebarOpen && document.fullscreenElement && sidebarEl && state.videoId
    );
  }

  function updateFullscreenSidebarChrome(fsPanelVisible = isFullscreenSidebarVisible()) {
    document.documentElement.classList.toggle('ytlr-fs-panel-open', fsPanelVisible);
    overlayBoxEl
      ?.querySelector('.ytlr-mini-sb')
      ?.classList.toggle(
        'ytlr-active',
        fsPanelVisible || (!document.fullscreenElement && Boolean(state.settings?.showSidebar))
      );
  }

  function openFullscreenSidebar() {
    const fsEl = document.fullscreenElement;
    if (!fsEl) return;
    if (!sidebarEl) buildSidebar();
    if (!sidebarEl || !state.videoId) return;

    state.fullscreenSidebarOpen = true;
    state.sidebarCollapsed = false;
    sidebarEl.classList.remove('ytlr-collapsed');
    const collapseBtn = sidebarEl.querySelector('.ytlr-sb-collapse-btn');
    if (collapseBtn) collapseBtn.textContent = '收起';

    // The same sidebar element is reused; while fullscreen stays active only
    // its visibility changes, so opening/closing does not rebuild or reflow
    // the normal secondary column.
    sidebarEl.classList.add('ytlr-fullscreen-panel');
    sidebarEl.classList.remove('ytlr-hidden');
    if (sidebarEl.parentElement !== fsEl) {
      fsEl.appendChild(sidebarEl);
    }
    updateFullscreenSidebarChrome(true);
    requestAnimationFrame(() => {
      if (state.fullscreenSidebarOpen && isFullscreenSidebarVisible()) {
        scrollToActiveCue(true);
      }
    });
  }

  function closeFullscreenSidebar() {
    if (
      !state.fullscreenSidebarOpen &&
      !sidebarEl?.classList.contains('ytlr-fullscreen-panel')
    ) {
      return;
    }
    state.fullscreenSidebarOpen = false;
    if (sidebarEl) {
      sidebarEl.classList.remove('ytlr-fullscreen-panel');
      if (document.fullscreenElement) {
        // Stay inside the fullscreen element (hidden) so the next T press is instant.
        sidebarEl.classList.add('ytlr-hidden');
      } else {
        if (state.videoId) mountSidebarIntoSecondary();
        sidebarEl.classList.toggle('ytlr-hidden', !state.settings?.showSidebar || !state.videoId);
      }
    }
    updateFullscreenSidebarChrome(false);
  }

  function toggleFullscreenSidebar() {
    if (!document.fullscreenElement) return;
    if (state.fullscreenSidebarOpen) {
      closeFullscreenSidebar();
    } else {
      openFullscreenSidebar();
    }
  }

  function mountSidebarIntoSecondary() {
    if (!sidebarEl || !state.videoId) return;
    if (isFullscreenSidebarVisible()) return;
    const secondary =
      document.querySelector('ytd-watch-flexy #secondary-inner') ||
      document.querySelector('ytd-watch-flexy #secondary');
    if (secondary && sidebarEl.parentElement !== secondary) {
      secondary.insertBefore(sidebarEl, secondary.firstChild);
    }
  }

  function updateTrackSelector() {
    if (!trackSelectEl) return;
    clearChildren(trackSelectEl);

    const lang = currentLang();
    const list = state.tracks.filter((t) => trackMatchesLang(t.languageCode, lang));
    const pref = preferredLang();
    const aiLang = state.aiTrack ? AI.normalizeLang(state.aiTrack.language) : '';
    const aiAvailable = Boolean(
      aiLang && (!pref || pref === aiLang) && aiCues(state.aiTrack).length > 0
    );

    if (list.length === 0 && !aiAvailable) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = `暂无${langLabel(lang)}字幕轨`;
      trackSelectEl.appendChild(opt);
      trackSelectEl.disabled = true;
      return;
    }
    trackSelectEl.disabled = false;

    for (const track of list) {
      const opt = document.createElement('option');
      opt.value = track.vssId || track.languageCode;
      opt.textContent = track.name || track.languageCode;
      if (!state.aiSelected && track.vssId === state.selectedVssId) {
        opt.selected = true;
      }
      trackSelectEl.appendChild(opt);
    }
    if (aiAvailable) {
      const aiOpt = document.createElement('option');
      aiOpt.value = AI_TRACK_VALUE;
      aiOpt.textContent = 'AI 字幕（Gemini）';
      if (state.aiSelected) aiOpt.selected = true;
      trackSelectEl.appendChild(aiOpt);
    }
  }

  function createCueRowElement(cue, idx) {
    const row = document.createElement('div');
    row.className = 'ytlr-cue-row';
    row.dataset.cueIndex = String(idx);

    const timeBadge = document.createElement('span');
    timeBadge.className = 'ytlr-cue-time';
    timeBadge.textContent = formatTimestamp(cue.startMs);
    timeBadge.title = '跳转到此句';
    timeBadge.addEventListener('click', (e) => {
      e.stopPropagation();
      if (videoEl) {
        videoEl.currentTime = cue.startMs / 1000;
        videoEl.play().catch(() => {});
      }
    });

    const body = document.createElement('div');
    body.className = 'ytlr-cue-body';

    const enDiv = document.createElement('div');
    enDiv.className = 'ytlr-cue-en';
    enDiv.appendChild(renderTokenizedFragment(cue.text, { lang: currentLang() }));

    const cnDiv = document.createElement('div');
    cnDiv.className = 'ytlr-cue-cn';
    if (!state.settings?.showLineTranslation) {
      cnDiv.classList.add('ytlr-hidden');
    } else {
      cnDiv.textContent = state.lineTranslations.get(cue.text) || '';
    }

    body.appendChild(enDiv);
    body.appendChild(cnDiv);
    row.appendChild(timeBadge);
    row.appendChild(body);

    return row;
  }

  function renderSidebarCueList() {
    if (!cueListEl) return;
    renderBatchToken += 1;
    const token = renderBatchToken;
    // Keep a snapshot: the batch below spans several frames, and a track switch
    // or navigation can replace state.cues in the meantime.
    const cues = state.cues;

    clearChildren(cueListEl);
    state.cueRowElements = new Array(cues.length);

    if (cues.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'ytlr-cue-empty';
      empty.textContent =
        state.domFallbackText
          ? '正在使用实时屏幕字幕识别（可直接在视频底部字幕上悬停或点击查词）。'
          : state.aiWorking
            ? 'AI 正在生成字幕，请稍候…'
            : state.aiEligible || state.aiSelected
              ? '当前视频暂时没有可用的英语/日语/韩语字幕。可以使用上方的 AI 生成字幕。'
              : `当前视频暂未检测到${preferredLang() ? langLabel(preferredLang()) : '英语、日语或韩语'}字幕。如果视频支持 CC 字幕，可尝试点击播放器右下角 CC 按钮。`;
      cueListEl.appendChild(empty);
      return;
    }

    const q = state.searchQuery;
    const indices = [];
    for (let i = 0; i < cues.length; i++) {
      if (!q || cues[i].text.toLowerCase().includes(q)) {
        indices.push(i);
      }
    }

    if (indices.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'ytlr-cue-empty';
      empty.textContent = `未找到包含 "${state.searchQuery}" 的字幕。`;
      cueListEl.appendChild(empty);
      return;
    }

    const CHUNK = 180;
    let cursor = 0;

    function appendChunk() {
      if (token !== renderBatchToken) return;
      const frag = document.createDocumentFragment();
      const end = Math.min(cursor + CHUNK, indices.length);
      for (; cursor < end; cursor++) {
        const idx = indices[cursor];
        const cue = cues[idx];
        // Defensive: never let a stale batch throw on a missing cue.
        if (!cue) continue;
        const row = createCueRowElement(cue, idx);
        if (idx === state.activeCueIndex) {
          row.classList.add('ytlr-cue-active');
        }
        state.cueRowElements[idx] = row;
        frag.appendChild(row);
      }
      cueListEl.appendChild(frag);
      refreshSavedWordMarks();

      if (cursor < indices.length) {
        requestAnimationFrame(appendChunk);
      } else {
        scrollToActiveCue(true);
      }
    }

    appendChunk();
  }

  function scrollToActiveCue(force = false) {
    if (!cueListEl || !state.settings?.autoScrollSidebar) return;
    if (!force && Date.now() < state.manualScrollUntil) return;
    const idx = state.activeCueIndex;
    if (idx < 0) return;
    const row = state.cueRowElements[idx];
    if (!row || !row.isConnected) return;

    const targetTop = row.offsetTop - cueListEl.clientHeight / 2 + row.clientHeight / 2;
    cueListEl.scrollTo({
      top: Math.max(0, targetTop),
      behavior: force ? 'auto' : 'smooth'
    });
  }

  function updateSidebarActiveCue(prevIdx, nextIdx) {
    if (prevIdx >= 0 && state.cueRowElements[prevIdx]) {
      state.cueRowElements[prevIdx].classList.remove('ytlr-cue-active');
    }
    if (nextIdx >= 0 && state.cueRowElements[nextIdx]) {
      state.cueRowElements[nextIdx].classList.add('ytlr-cue-active');
      scrollToActiveCue(false);
    }
  }

  // ==================== Line Translation ====================
  async function ensureLineTranslation(text, cueIdx) {
    if (!text || !state.settings?.showLineTranslation) return;
    if (state.lineTranslations.has(text)) {
      applyLineTranslationToUI(text, cueIdx);
      return;
    }
    if (state.pendingLineTranslations.has(text)) return;
    state.pendingLineTranslations.add(text);

    const res = await sendRuntimeMessage({
      type: 'TRANSLATE_LINE',
      text,
      lang: currentLang()
    });
    state.pendingLineTranslations.delete(text);

    if (res?.translation) {
      state.lineTranslations.set(text, res.translation);
      applyLineTranslationToUI(text, cueIdx);
    }
  }

  function applyLineTranslationToUI(text, cueIdx) {
    if (!state.settings?.showLineTranslation) return;
    const translated = state.lineTranslations.get(text) || '';
    if (!translated) return;

    // Update overlay if this is still the active text
    if (state.lastRenderedOverlayText === text && overlayCnEl) {
      overlayCnEl.textContent = translated;
      overlayCnEl.classList.remove('ytlr-hidden');
      applyOverlayPosition();
    }

    // Update sidebar row
    if (typeof cueIdx === 'number' && cueIdx >= 0 && state.cueRowElements[cueIdx]) {
      const cnEl = state.cueRowElements[cueIdx].querySelector('.ytlr-cue-cn');
      if (cnEl) {
        cnEl.textContent = translated;
        cnEl.classList.remove('ytlr-hidden');
      }
    }
  }

  // ==================== Subtitle Sync Loop ====================
  function updateNativeCaptionHiding() {
    const lang = currentLang();
    const hasLangTrack = state.tracks.some((t) => trackMatchesLang(t.languageCode, lang));
    const hasSubtitles = state.cues.length > 0 || Boolean(state.domFallbackText) || hasLangTrack;
    const shouldHide = Boolean(state.settings?.enabled && state.videoId && hasSubtitles);
    document.documentElement.classList.toggle('ytlr-hide-native-cc', shouldHide);
  }

  function renderOverlaySubtitle(text, cueIdx) {
    if (!overlayEl || !overlayEnEl || !overlayCnEl) return;

    const enabled = Boolean(state.settings?.enabled);
    if (!enabled) {
      finishOverlayDrag(false);
    }
    if (!enabled || !text) {
      if (enabled && dragState.active && dragState.moved) {
        return;
      }
      overlayEl.classList.add('ytlr-hidden');
      state.lastRenderedOverlayText = null;
      return;
    }

    overlayEl.classList.remove('ytlr-hidden');

    if (state.lastRenderedOverlayText !== text) {
      clearChildren(overlayEnEl);
      overlayEnEl.appendChild(renderTokenizedFragment(text, { lang: currentLang() }));
      state.lastRenderedOverlayText = text;
      refreshSavedWordMarks();
    }

    if (state.settings?.showLineTranslation) {
      const cachedCn = state.lineTranslations.get(text) || '';
      if (cachedCn) {
        overlayCnEl.textContent = cachedCn;
        overlayCnEl.classList.remove('ytlr-hidden');
      } else {
        overlayCnEl.textContent = '翻译中...';
        overlayCnEl.classList.remove('ytlr-hidden');
        ensureLineTranslation(text, cueIdx);
      }

      // Quietly prefetch next 2 cues for smooth bilingual playback
      if (cueIdx >= 0) {
        for (let k = 1; k <= 2; k++) {
          const nextCue = state.cues[cueIdx + k];
          if (nextCue && !state.lineTranslations.has(nextCue.text)) {
            ensureLineTranslation(nextCue.text, cueIdx + k);
          }
        }
      }
    } else {
      overlayCnEl.classList.add('ytlr-hidden');
    }

    applyOverlayPosition();
  }

  function syncSubtitle() {
    if (!state.videoId || !videoEl) return;

    if (playerEl?.classList.contains('ad-showing')) {
      renderOverlaySubtitle('', -1);
      return;
    }

    if (state.cues.length > 0) {
      const timeMs = (videoEl.currentTime || 0) * 1000;
      const nextIdx = findCueIndexAt(timeMs);
      if (nextIdx !== state.activeCueIndex) {
        const prevIdx = state.activeCueIndex;
        state.activeCueIndex = nextIdx;
        updateSidebarActiveCue(prevIdx, nextIdx);
      }
      const text = nextIdx >= 0 ? state.cues[nextIdx].text : '';
      renderOverlaySubtitle(text, nextIdx);
    } else {
      readDomCaptions(false);
      if (state.domFallbackText) {
        renderOverlaySubtitle(state.domFallbackText, -1);
      } else {
        renderOverlaySubtitle('', -1);
      }
    }
  }

  function startSyncTimer() {
    stopSyncTimer();
    syncTimer = setInterval(syncSubtitle, 100);
  }

  function stopSyncTimer() {
    if (syncTimer) {
      clearInterval(syncTimer);
      syncTimer = null;
    }
  }

  // ==================== Settings & Controls ====================
  async function toggleSetting(key) {
    const current = Boolean(state.settings?.[key]);
    const next = await saveSettings({ [key]: !current });
    state.settings = next;
    applySettingsToUI();
  }

  // Drops the current track/cues and asks the bridge to resolve the language
  // again (auto-detect) or load the manually chosen one.
  let lastLangSwitch = { lang: '', at: 0 };

  // Keeps the overlay/sidebar language styling and labels in sync with the
  // selected subtitle language (called on switches and on settings changes).
  function applyLanguageLabels(lang = currentLang()) {
    const isJa = lang === 'ja';
    const isKo = lang === 'ko';
    const pendingAuto = !preferredLang() && !state.lang;
    for (const el of [overlayEl, cueListEl, sidebarEl]) {
      if (!el) continue;
      el.classList.toggle('ytlr-lang-ja', isJa);
      el.classList.toggle('ytlr-lang-ko', isKo);
    }
    if (!sidebarEl) return;
    const titleEl = sidebarEl.querySelector('.ytlr-sb-title');
    if (titleEl) {
      const tag = pendingAuto ? '自动' : isJa ? '日' : isKo ? '韩' : 'EN';
      titleEl.textContent = `Language Reactor · ${tag}→中`;
    }
  }

  function switchSubtitleLanguage() {
    const request = requestLang();
    const now = Date.now();
    // A popup change can arrive through both saveSettings and storage.onChanged;
    // run once per switch.
    if (lastLangSwitch.lang === request && now - lastLangSwitch.at < 1200) return;
    lastLangSwitch = { lang: request, at: now };

    stopAiSubtitles();
    state.aiTrack = null;
    state.aiSelected = false;
    state.aiUserChosen = false;
    state.aiEligible = false;
    state.aiProblem = null;
    state.aiProblemDetail = '';
    state.aiProgress = { doneMs: 0, totalMs: null };
    state.aiRetryNote = '';
    const videoId = state.videoId;

    state.lang = preferredLang();
    state.tracks = [];
    state.selectedVssId = '';
    state.cues = [];
    state.activeCueIndex = -1;
    state.domFallbackText = '';
    state.lastRenderedOverlayText = null;
    state.lineTranslations.clear();
    state.pendingLineTranslations.clear();

    updateTrackSelector();
    updateNativeCaptionHiding();
    applyLanguageLabels(currentLang());
    renderSidebarCueList();
    if (overlayEl) overlayEl.classList.add('ytlr-hidden');

    renderAiPanel();
    if (!state.videoId) return;
    if (sidebarStatusEl) {
      sidebarStatusEl.textContent =
        request === 'auto' ? '正在自动检测字幕语言...' : `正在加载${langLabel(request)}字幕...`;
    }
    postToBridge('REQUEST_SUBTITLES', {
      videoId: state.videoId,
      lang: request,
      preferredVssId: '',
      force: true
    });
    loadSavedAiTrack(videoId);
    setTimeout(() => {
      if (state.videoId === videoId && state.cues.length === 0 && !state.domFallbackText) {
        markAiEligible();
      }
    }, 5500);
  }

  function applySettingsToUI() {
    const s = state.settings;
    if (!s) return;

    syncFullscreenShortcutSetting(s.enabled);

    const pref = preferredLang();
    const langChanged = state.langPref !== pref;
    state.langPref = pref;
    if (pref) {
      state.lang = pref;
    } else if (state.lang !== 'ja' && state.lang !== 'en' && state.lang !== 'ko') {
      state.lang = '';
    }
    const lang = currentLang();

    const fontStack = getFontStack(s.fontFamily);
    if (overlayEl) {
      overlayEl.style.setProperty('--ytlr-font-size', `${s.fontSize || 24}px`);
      overlayEl.style.setProperty('--ytlr-font-family', fontStack);
    }
    applyLanguageLabels(lang);

    updatePlayerBtnState();
    updateNativeCaptionHiding();

    // Mini buttons inside overlay
    const fsPanelVisible = isFullscreenSidebarVisible();
    updateFullscreenSidebarChrome(fsPanelVisible);
    overlayBoxEl?.querySelector('.ytlr-mini-cn')?.classList.toggle('ytlr-active', Boolean(s.showLineTranslation));
    overlayBoxEl?.querySelector('.ytlr-mini-pause')?.classList.toggle('ytlr-active', Boolean(s.autoPauseOnHover));

    // Sidebar visibility & controls
    if (sidebarEl) {
      sidebarEl.style.setProperty('--ytlr-font-family', fontStack);
      const fsMounted = Boolean(
        document.fullscreenElement && sidebarEl.parentElement === document.fullscreenElement
      );
      const sidebarVisible = fsMounted
        ? fsPanelVisible
        : Boolean(s.showSidebar && state.videoId);
      sidebarEl.classList.toggle('ytlr-fullscreen-panel', fsPanelVisible);
      sidebarEl.classList.toggle('ytlr-hidden', !sidebarVisible);
      const enBtn = sidebarEl.querySelector('.ytlr-sb-enable-btn');
      if (enBtn) {
        enBtn.textContent = s.enabled ? '已开启' : '已关闭';
        enBtn.classList.toggle('ytlr-active', Boolean(s.enabled));
      }
      sidebarEl.querySelector('.ytlr-sb-cn-btn')?.classList.toggle('ytlr-active', Boolean(s.showLineTranslation));
      sidebarEl.querySelector('.ytlr-sb-pause-btn')?.classList.toggle('ytlr-active', Boolean(s.autoPauseOnHover));
      sidebarEl.querySelector('.ytlr-sb-pron-btn')?.classList.toggle('ytlr-active', Boolean(s.autoPronounceOnHover));
      sidebarEl.querySelector('.ytlr-sb-scroll-btn')?.classList.toggle('ytlr-active', Boolean(s.autoScrollSidebar));
    }

    // Toggle sidebar cue CN lines visibility
    if (cueListEl) {
      cueListEl.querySelectorAll('.ytlr-cue-cn').forEach((el) => {
        el.classList.toggle('ytlr-hidden', !s.showLineTranslation);
      });
    }

    if (langChanged) {
      switchSubtitleLanguage();
      return;
    }

    applyOverlayPosition();
    syncSubtitle();
    refreshSavedWordMarks();
  }

  // ==================== Observers & Video Attachment ====================
  function readDomCaptions(shouldSync = true) {
    if (!playerEl || state.cues.length > 0) return;
    let segs = playerEl.querySelectorAll('.ytp-caption-window-container .ytp-caption-segment');
    if (segs.length === 0) {
      segs = playerEl.querySelectorAll('.ytp-caption-window-container .caption-window');
    }
    const parts = [];
    segs.forEach((s) => {
      const t = (s.textContent || '').trim();
      if (t) parts.push(t);
    });
    // Japanese captions are written without spaces; English segments need one.
    const joined = currentLang() === 'ja' ? parts.join('') : parts.join(' ');
    const text = joined.replace(/\s+/g, ' ').trim();
    if (text !== state.domFallbackText) {
      state.domFallbackText = text;
      if (text && sidebarStatusEl && state.cues.length === 0) {
        sidebarStatusEl.textContent = '实时屏幕字幕识别中';
      }
      updateNativeCaptionHiding();
      if (shouldSync) syncSubtitle();
    }
  }

  function attachDomCaptionFallbackObserver() {
    if (captionDomObserver) {
      captionDomObserver.disconnect();
      captionDomObserver = null;
    }
    if (!playerEl) return;

    readDomCaptions(true);
    captionDomObserver = new MutationObserver(() => readDomCaptions(true));
    captionDomObserver.observe(playerEl, {
      childList: true,
      subtree: true,
      characterData: true
    });
  }

  function attachPlayerElements() {
    const nextPlayer = document.getElementById('movie_player');
    const nextVideo = nextPlayer?.querySelector('video.html5-main-video') || document.querySelector('video.html5-main-video');

    if (!nextPlayer || !nextVideo) return false;

    if (playerEl !== nextPlayer) {
      playerEl = nextPlayer;
      if (playerResizeObserver) playerResizeObserver.disconnect();
      if (typeof ResizeObserver !== 'undefined') {
        playerResizeObserver = new ResizeObserver(() => scheduleOverlayReposition());
        playerResizeObserver.observe(playerEl);
      }
      attachDomCaptionFallbackObserver();
    }

    if (videoEl !== nextVideo) {
      videoEl = nextVideo;
      videoEl.addEventListener('timeupdate', syncSubtitle);
      videoEl.addEventListener('seeked', syncSubtitle);
      videoEl.addEventListener('play', () => {
        startSyncTimer();
        // If user manually hit play, clear hover/click pause flags
        state.tooltip.pausedByHover = false;
        state.tooltip.pausedByClick = false;
      });
      videoEl.addEventListener('pause', () => {
        stopSyncTimer();
        syncSubtitle();
      });
    }

    if (videoEl && !videoEl.paused && !syncTimer) {
      startSyncTimer();
    }

    buildOverlay();
    ensurePlayerControlButton();
    buildSidebar();
    return true;
  }

  function watchSecondaryContainer() {
    if (secondaryObserver) secondaryObserver.disconnect();
    const root = document.querySelector('ytd-app') || document.body;
    let scheduled = false;
    secondaryObserver = new MutationObserver(() => {
      if (!state.videoId || scheduled) return;
      if (
        playerEl?.isConnected &&
        videoEl?.isConnected &&
        overlayEl?.isConnected &&
        playerBtnEl?.isConnected &&
        sidebarEl?.isConnected
      ) {
        return;
      }
      scheduled = true;
      requestAnimationFrame(() => {
        scheduled = false;
        if (!state.videoId) return;
        if (!playerEl?.isConnected || !overlayEl?.isConnected || !videoEl?.isConnected) {
          attachPlayerElements();
        }
        mountSidebarIntoSecondary();
        if (!playerBtnEl?.isConnected) {
          ensurePlayerControlButton();
        }
      });
    });
    secondaryObserver.observe(root, { childList: true, subtree: true });
  }

  // ==================== Bridge Messages ====================
  window.addEventListener('message', (event) => {
    if (event.source !== window || !event.data || event.data.source !== BRIDGE_SOURCE) return;
    const { type, payload } = event.data;

    if (type === 'YTLR_FULLSCREEN_SIDEBAR_TOGGLE') {
      if (!state.settings?.enabled) return;
      toggleFullscreenSidebar();
      return;
    }

    if (!payload || payload.videoId !== state.videoId) return;

    if (type === 'YTLR_TRACKS_FOUND') {
      state.tracks = Array.isArray(payload.tracks) ? payload.tracks : [];
      console.info('[YTLR] tracks found:', state.tracks.length, state.tracks.map((t) => t.languageCode));
      if (state.aiSelected) {
        if (!state.selectedVssId && state.tracks.length > 0) {
          const langTracks = state.tracks.filter((t) => trackMatchesLang(t.languageCode, currentLang()));
          const chosen = langTracks.find((t) => !t.isAuto) || langTracks[0];
          if (chosen) state.selectedVssId = chosen.vssId || chosen.languageCode;
        }
        updateTrackSelector();
        return;
      }

      // In auto mode the bridge resolves the language from the available tracks.
      const pref = preferredLang();
      const bridgeLang =
        payload.lang === 'ja' || payload.lang === 'en' || payload.lang === 'ko' ? payload.lang : '';
      let langDetected = false;
      if (!pref && bridgeLang && state.lang !== bridgeLang) {
        state.lang = bridgeLang;
        langDetected = true;
        if (state.cues.length > 0) {
          state.cues = [];
          state.activeCueIndex = -1;
        }
        state.lastRenderedOverlayText = null;
        state.lineTranslations.clear();
        state.pendingLineTranslations.clear();
        applyLanguageLabels(bridgeLang);
      }

      const lang = currentLang();
      if (!state.selectedVssId && state.tracks.length > 0) {
        const langTracks = state.tracks.filter((t) => trackMatchesLang(t.languageCode, lang));
        const chosen = langTracks.find((t) => !t.isAuto) || langTracks[0];
        if (chosen) state.selectedVssId = chosen.vssId || chosen.languageCode;
      }
      updateTrackSelector();
      updateNativeCaptionHiding();
      if (langDetected) renderSidebarCueList();
      if (state.cues.length === 0 && sidebarStatusEl) {
        const hasLangTrack = state.tracks.some((t) => trackMatchesLang(t.languageCode, lang));
        sidebarStatusEl.textContent = state.selectedVssId
          ? `已找到${langLabel(lang)}字幕轨，正在加载...`
          : hasLangTrack
            ? '已找到字幕轨，正在加载...'
            : `${missingTrackLabel()}（可点 ↻ 重试）`;
      }
    } else if (type === 'YTLR_SUBTITLES_LOADED') {
      const cues = Array.isArray(payload.cues) ? payload.cues : [];
      if (cues.length === 0) return;

      if (state.aiSelected) {
        if (state.aiUserChosen) return;
        // A saved AI track restored automatically gives way to a real YouTube track.
        stopAiSubtitles();
        state.aiSelected = false;
        state.aiUserChosen = false;
        state.aiEligible = false;
        state.aiProblem = null;
        state.aiProblemDetail = '';
        state.lang = preferredLang();
        updateTrackSelector();
        renderAiPanel();
      }

      const pref = preferredLang();
      const incomingLang = String(payload.lang || '');
      // Manual override: only show subtitles in the chosen language. Auto mode:
      // accept the first supported language the video provides.
      if (incomingLang) {
        if (pref) {
          if (!trackMatchesLang(incomingLang, pref)) return;
        } else {
          const detected = trackMatchesLang(incomingLang, 'ja')
            ? 'ja'
            : trackMatchesLang(incomingLang, 'ko')
              ? 'ko'
              : trackMatchesLang(incomingLang, 'en')
                ? 'en'
                : '';
          if (!detected) return;
          // Once auto-detection has settled, ignore tracks the page fetched in
          // the other language for its own player UI.
          if (state.lang && state.lang !== detected) return;
          if (state.lang !== detected) {
            state.lang = detected;
            state.lineTranslations.clear();
            state.pendingLineTranslations.clear();
            state.lastRenderedOverlayText = null;
            applyLanguageLabels(detected);
            updateTrackSelector();
          }
        }
      }

      console.info('[YTLR] subtitles loaded:', payload.lang, cues.length, 'cues');
      const groupedCues = buildCueTimeline(cues);
      console.info('[YTLR] subtitles grouped:', groupedCues.length, 'lines');
      state.cues = groupedCues;
      state.domFallbackText = '';
      state.aiEligible = false;
      state.activeCueIndex = -1;
      if (sidebarStatusEl) {
        const label = trackMatchesLang(incomingLang, 'ja')
          ? '日本語'
          : trackMatchesLang(incomingLang, 'ko')
            ? '한국어'
            : trackMatchesLang(incomingLang, 'en')
              ? 'English'
              : incomingLang;
        sidebarStatusEl.textContent = `${label}${payload.isAuto ? ' (自动)' : ''} · ${groupedCues.length} 句`;
      }
      updateNativeCaptionHiding();
      renderAiPanel();
      renderSidebarCueList();
      syncSubtitle();
    } else if (type === 'YTLR_NO_TRACK' || type === 'YTLR_NO_ENGLISH_TRACK') {
      console.info('[YTLR] no track for', payload.videoId, payload.lang || '');
      if (state.aiSelected) {
        renderAiPanel();
        return;
      }
      if (state.cues.length === 0 && sidebarStatusEl && !state.aiProblem) {
        sidebarStatusEl.textContent = `${missingTrackLabel()}（可点 ↻ 重试）`;
      }
      updateNativeCaptionHiding();
      renderSidebarCueList();
      if (state.cues.length === 0) markAiEligible();
    }
  });

  // ==================== Navigation & Lifecycle ====================
  function resetForVideo(newVideoId) {
    if (state.fullscreenSidebarOpen || sidebarEl?.classList.contains('ytlr-fullscreen-panel')) {
      closeFullscreenSidebar();
    }
    finishOverlayDrag(false);
    hideTooltip(false);
    stopSyncTimer();
    stopAiSubtitles();
    state.aiTrack = null;
    state.aiSelected = false;
    state.aiUserChosen = false;
    state.aiEligible = false;
    state.aiProblem = null;
    state.aiProblemDetail = '';
    state.aiProgress = { doneMs: 0, totalMs: null };
    state.aiRetryNote = '';
    renderAiPanel();

    state.videoId = newVideoId;
    state.langPref = preferredLang();
    state.lang = state.langPref;
    state.tracks = [];
    state.selectedVssId = '';
    state.cues = [];
    state.activeCueIndex = -1;
    state.domFallbackText = '';
    state.lastRenderedOverlayText = null;
    state.lineTranslations.clear();
    state.pendingLineTranslations.clear();
    state.searchQuery = '';
    if (searchInputEl) searchInputEl.value = '';

    // Cancel any partially rendered cue batch before the cue list is cleared.
    renderSidebarCueList();

    updateNativeCaptionHiding();

    if (!newVideoId) {
      renderAiPanel();
      if (overlayEl) overlayEl.classList.add('ytlr-hidden');
      if (sidebarEl) sidebarEl.classList.add('ytlr-hidden');
      return;
    }

    console.info('[YTLR] init video:', newVideoId, 'lang:', requestLang());
    attachPlayerElements();
    if (sidebarStatusEl) {
      sidebarStatusEl.textContent =
        requestLang() === 'auto' ? '正在自动检测字幕语言...' : `正在加载${langLabel()}字幕...`;
    }
    updateTrackSelector();
    applyLanguageLabels(currentLang());
    loadSavedAiTrack(newVideoId);

    const tryAttachAndRequest = (attempt) => {
      if (state.videoId !== newVideoId) return;
      attachPlayerElements();
      applySettingsToUI();
      postToBridge(attempt === 0 ? 'BRIDGE_READY' : 'REQUEST_SUBTITLES', {
        videoId: newVideoId,
        lang: requestLang(),
        preferredVssId: state.selectedVssId,
        force: attempt >= 3 && !state.domFallbackText
      });
    };

    tryAttachAndRequest(0);
    [600, 1500, 3000].forEach((delay, idx) => {
      setTimeout(() => {
        if (state.videoId === newVideoId && state.cues.length === 0) {
          tryAttachAndRequest(idx + 1);
        }
      }, delay);
    });
    setTimeout(() => {
      if (
        state.videoId === newVideoId &&
        state.cues.length === 0 &&
        !state.domFallbackText
      ) {
        if (!state.aiSelected && !state.aiProblem && sidebarStatusEl) {
          sidebarStatusEl.textContent = `暂未获取到${preferredLang() ? langLabel(preferredLang()) : '英语、日语或韩语'}字幕（可点 ↻ 重试）`;
        }
        markAiEligible();
      }
    }, 5500);
  }

  function checkRouteChange() {
    const nextVideoId = getWatchVideoId();
    if (nextVideoId !== state.videoId) {
      resetForVideo(nextVideoId);
    }
  }

  // ==================== Global Events ====================
  window.addEventListener(
    'click',
    (e) => {
      if (!dragState.suppressClick) return;
      dragState.suppressClick = false;
      clearSuppressClickTimer();
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
    },
    true
  );

  document.addEventListener('click', (e) => {
    if (Date.now() < phraseClickGuardUntil) return;
    if (!state.tooltip.visible) return;
    if (tooltipEl?.contains(e.target) || e.target?.closest?.('.ytlr-word')) return;
    const wasPhrase = state.tooltip.mode === 'phrase';
    hideTooltip(wasPhrase);
  });

  // Drag-select multiple words in a subtitle line to look up and speak the phrase.
  document.addEventListener(
    'pointerup',
    (e) => {
      if (e.button !== 0) return;
      if (!state.settings?.enabled) return;
      if (e.target?.closest?.('.ytlr-tooltip')) return;

      // Wait for the click that follows the drag, then inspect the final selection.
      setTimeout(() => {
        if (!state.settings?.enabled) return;
        if (dragState.active && dragState.moved) return;
        const info = getPhraseSelectionInfo();
        if (!info) return;
        showPhraseTooltip(info);
      }, 0);
    },
    true
  );

  // A phrase card lives only while the pointer is on the selected phrase (or on
  // the card); as soon as it moves away the card closes and the highlight goes.
  document.addEventListener(
    'pointermove',
    (e) => {
      if (!state.tooltip.visible || state.tooltip.mode !== 'phrase') return;
      if (isPointerInsidePhraseCard(e.clientX, e.clientY)) {
        clearTooltipHideTimer();
        return;
      }
      scheduleHideTooltip(220);
    },
    { passive: true, capture: true }
  );

  document.addEventListener('fullscreenchange', () => {
    if (!document.fullscreenElement) {
      state.fullscreenSidebarOpen = false;
      if (sidebarEl) {
        sidebarEl.classList.remove('ytlr-fullscreen-panel');
        if (state.videoId) mountSidebarIntoSecondary();
        sidebarEl.classList.toggle('ytlr-hidden', !state.settings?.showSidebar || !state.videoId);
      }
    } else if (sidebarEl && state.videoId) {
      const fsEl = document.fullscreenElement;
      if (sidebarEl.parentElement !== fsEl) {
        // Pre-mount hidden so the first T press is instant too.
        if (!state.fullscreenSidebarOpen) sidebarEl.classList.add('ytlr-hidden');
        fsEl.appendChild(sidebarEl);
      }
    }
    updateFullscreenSidebarChrome();
    scheduleOverlayReposition();
    if (tooltipEl && state.tooltip.visible) {
      ensureTooltipEl();
      positionTooltip(state.tooltip.anchorEl);
    }
  });

  function isEditableTarget(e) {
    const candidates = [document.activeElement, e.target];
    if (typeof e.composedPath === 'function') {
      const path = e.composedPath();
      if (Array.isArray(path) && path.length > 0) {
        candidates.push(path[0]);
      }
    }
    return candidates.some((el) => {
      if (!el || el.nodeType !== 1) return false;
      const tag = el.tagName?.toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select') return true;
      return Boolean(el.isContentEditable);
    });
  }

  document.addEventListener(
    'keydown',
    (e) => {
      if (e.key === 'Escape' && state.tooltip.visible) {
        hideTooltip(true);
        return;
      }

      if (e.isComposing || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
      if (isEditableTarget(e)) return;

      const key = e.key.toLowerCase();
      if (key === 'r' && state.tooltip.visible && state.settings?.enabled) {
        if (e.repeat) return;
        e.preventDefault();
        e.stopPropagation();
        toggleSaveCurrentWord();
        return;
      }

      if (!state.settings?.enabled || !state.settings?.keyboardShortcuts) return;
      if (!state.videoId || !videoEl || state.cues.length === 0) return;

      if (key === 'a' || key === 's' || key === 'd') {
        const timeMs = (videoEl.currentTime || 0) * 1000;
        let idx = state.activeCueIndex;
        if (idx < 0) {
          idx = state.cues.findIndex((c) => c.startMs >= timeMs);
          if (idx < 0) idx = state.cues.length - 1;
        }

        let targetIdx = idx;
        if (key === 'a') targetIdx = Math.max(0, idx - 1);
        else if (key === 'd') targetIdx = Math.min(state.cues.length - 1, idx + 1);

        const targetCue = state.cues[targetIdx];
        if (targetCue) {
          e.preventDefault();
          e.stopPropagation();
          videoEl.currentTime = targetCue.startMs / 1000 + 0.01;
        }
      }
    },
    true
  );

  // Sync settings & vocab changes live from popup
  if (chrome?.storage?.onChanged) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      if (changes[STORAGE_KEYS.SETTINGS]) {
        state.settings = globalThis.YTLR_SETTINGS.mergeSettings(changes[STORAGE_KEYS.SETTINGS].newValue);
        applySettingsToUI();
      }
      if (changes[STORAGE_KEYS.VOCAB]) {
        const list = Array.isArray(changes[STORAGE_KEYS.VOCAB].newValue)
          ? changes[STORAGE_KEYS.VOCAB].newValue
          : [];
        state.savedWords = new Set(list.map((v) => v.word?.toLowerCase()).filter(Boolean));
        refreshSavedWordMarks();
      }
      if (changes[AI.KEY_STORAGE_KEY]) {
        applyAiKeyConfigured(Boolean(changes[AI.KEY_STORAGE_KEY].newValue));
      }
    });
  }

  async function init() {
    initVoices();
    state.settings = await loadSettings();

    const vocabRes = await sendRuntimeMessage({ type: 'GET_VOCAB' });
    if (Array.isArray(vocabRes?.list)) {
      state.savedWords = new Set(vocabRes.list.map((v) => v.word?.toLowerCase()).filter(Boolean));
    }

    watchSecondaryContainer();

    window.addEventListener('yt-navigate-finish', checkRouteChange);
    window.addEventListener('popstate', checkRouteChange);
    setInterval(checkRouteChange, 900);
    window.addEventListener('focus', () => {
      if (state.aiEligible || state.aiProblem) refreshAiKeyStatus();
    });
    refreshAiKeyStatus();

    const initialId = getWatchVideoId();
    if (initialId) {
      resetForVideo(initialId);
    }
  }

  init();
})();
