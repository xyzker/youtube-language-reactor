(function (global) {
  'use strict';

  // Three subtitle languages are supported: English (space separated words),
  // Japanese (no spaces, so words come from ICU segmentation plus a kana-tail
  // un-merger for conjugated forms) and Korean (spaced eojeols split by ICU).
  // Everything in this module takes a `lang` argument and falls back to English
  // so existing call sites keep working.

  const WORD_RE = /([A-Za-z]+(?:['’][A-Za-z]+)*(?:-[A-Za-z]+)*)/g;
  const PHRASE_WORD_RE = /[A-Za-z]+(?:['’][A-Za-z]+)*(?:-[A-Za-z]+)*/g;
  const MAX_PHRASE_CHARS = 300;

  function normalizeLang(lang) {
    if (lang === 'ja') return 'ja';
    if (lang === 'ko') return 'ko';
    return 'en';
  }

  function getJa() {
    return global.YTLR_JA || null;
  }

  function getKo() {
    return global.YTLR_KO || null;
  }

  function normalizeLookupWord(raw) {
    if (!raw || typeof raw !== 'string') return '';
    return raw
      .replace(/’/g, "'")
      .replace(/^[^A-Za-z]+|[^A-Za-z]+$/g, '')
      .toLowerCase();
  }

  function normalizeJaLookupWord(raw) {
    const ja = getJa();
    if (!ja) return String(raw || '').trim();
    return ja.normalizeWord(raw);
  }

  // ==================== English ====================
  function tokenizeEnglish(text) {
    const tokens = [];
    let lastIndex = 0;
    WORD_RE.lastIndex = 0;

    let match;
    while ((match = WORD_RE.exec(text)) !== null) {
      if (match.index > lastIndex) {
        tokens.push({
          type: 'text',
          value: text.slice(lastIndex, match.index)
        });
      }
      const word = match[1];
      const normalized = normalizeLookupWord(word);
      if (normalized) {
        tokens.push({
          type: 'word',
          value: word,
          normalized
        });
      } else {
        tokens.push({
          type: 'text',
          value: word
        });
      }
      lastIndex = match.index + word.length;
    }

    if (lastIndex < text.length) {
      tokens.push({
        type: 'text',
        value: text.slice(lastIndex)
      });
    }
    return tokens;
  }

  // ==================== Japanese ====================
  function tokenizeJapanese(text) {
    const ja = getJa();
    const tokens = [];
    const segments = ja ? ja.segmentWords(text) : [{ text: String(text || ''), word: true }];

    for (const segment of segments) {
      const value = segment.text;
      if (!value) continue;
      if (segment.word) {
        const normalized = ja ? ja.normalizeWord(value) : value;
        if (normalized) {
          tokens.push({ type: 'word', value, normalized });
        } else {
          tokens.push({ type: 'text', value });
        }
      } else {
        tokens.push({ type: 'text', value });
      }
    }
    return tokens;
  }

  // ==================== Korean ====================
  function tokenizeKorean(text) {
    const ko = getKo();
    const tokens = [];
    if (!ko) return tokenizeEnglish(text);
    const segments = ko.segmentWords(text);

    for (const segment of segments) {
      const value = segment.text;
      if (!value) continue;
      if (segment.word) {
        const normalized = ko.normalizeWord(value);
        if (normalized) {
          tokens.push({ type: 'word', value, normalized });
        } else {
          tokens.push({ type: 'text', value });
        }
      } else {
        tokens.push({ type: 'text', value });
      }
    }
    return tokens;
  }

  function tokenizeText(text, lang) {
    if (!text || typeof text !== 'string') return [];
    const langId = normalizeLang(lang);
    if (langId === 'ja') return tokenizeJapanese(text);
    if (langId === 'ko') return tokenizeKorean(text);
    return tokenizeEnglish(text);
  }

  function renderTokenizedFragment(text, options) {
    const frag = document.createDocumentFragment();
    const lang = normalizeLang(options?.lang);
    const tokens = tokenizeText(text, lang);
    const contextText = text;
    const className = options?.wordClassName || 'ytlr-word';

    for (const token of tokens) {
      if (token.type === 'word') {
        const span = document.createElement('span');
        span.className = className;
        span.textContent = token.value;
        span.dataset.word = token.normalized;
        span.dataset.display = token.value;
        span.dataset.context = contextText;
        frag.appendChild(span);
      } else {
        frag.appendChild(document.createTextNode(token.value));
      }
    }
    return frag;
  }

  // ==================== Phrase helpers ====================
  function splitPhraseWords(text, lang) {
    if (!text || typeof text !== 'string') return [];
    const langId = normalizeLang(lang);
    if (langId === 'ja') {
      const ja = getJa();
      if (!ja) return [];
      return ja.splitWords(text);
    }
    if (langId === 'ko') {
      const ko = getKo();
      return ko ? ko.splitWords(text) : [];
    }
    const matches = text.match(PHRASE_WORD_RE) || [];
    const words = [];
    for (const match of matches) {
      const normalized = normalizeLookupWord(match);
      if (normalized) words.push(normalized);
    }
    return words;
  }

  function countPhraseWords(text, lang) {
    if (!text) return 0;
    const langId = normalizeLang(lang);
    if (langId === 'ja') {
      const ja = getJa();
      return ja ? ja.countWords(text) : String(text).trim().length > 0 ? 1 : 0;
    }
    if (langId === 'ko') {
      const ko = getKo();
      return ko ? ko.countWords(text) : String(text).trim().split(/\s+/).filter(Boolean).length;
    }
    const matches = String(text).match(PHRASE_WORD_RE);
    return matches ? matches.length : 0;
  }

  // Drag-selected text: English keeps letters/digits, punctuation is trimmed.
  // Japanese and Korean may not drop their script, so only edge punctuation
  // and spacing go.
  function normalizeSelectedPhrase(raw, lang) {
    const langId = normalizeLang(lang);
    if (langId === 'ja' || langId === 'ko') {
      const helper = langId === 'ja' ? getJa() : getKo();
      const str = String(raw || '');
      if (helper) return helper.normalizePhrase(str);
      return str.replace(/\s+/g, ' ').trim();
    }
    return String(raw || '')
      .replace(/[’‘]/g, "'")
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/^[^A-Za-z0-9]+/, '')
      .replace(/[^A-Za-z0-9]+$/, '')
      .trim();
  }

  // Vocabulary keys are stored exactly as the user selected them, e.g. "a little
  // bit" or "take, off". Only multi-word keys become phrase match lists; single
  // words stay plain set membership in the caller.
  function getSavedPhraseWordLists(savedWords, lang) {
    const lists = [];
    if (!savedWords) return lists;
    for (const key of savedWords) {
      if (!key || typeof key !== 'string') continue;
      const words = splitPhraseWords(key, lang);
      if (words.length >= 2) lists.push(words);
    }
    lists.sort((a, b) => b.length - a.length);
    return lists;
  }

  // Returns the consecutive word runs covered by any saved phrase occurrence.
  // Consecutive word tokens are compared directly, so punctuation between them
  // is ignored and each phrase stays a single connected run.
  function collectPhraseWordRuns(words, phraseLists) {
    const runs = [];
    if (!Array.isArray(words) || !Array.isArray(phraseLists)) return runs;
    for (let i = 0; i < words.length; i += 1) {
      for (const parts of phraseLists) {
        if (i + parts.length > words.length) continue;
        let matches = true;
        for (let k = 0; k < parts.length; k += 1) {
          if (words[i + k] !== parts[k]) {
            matches = false;
            break;
          }
        }
        if (!matches) continue;
        const run = [];
        for (let k = 0; k < parts.length; k += 1) run.push(i + k);
        runs.push(run);
        i += parts.length - 1;
        break;
      }
    }
    return runs;
  }

  function collectPhraseWordIndexes(words, phraseLists) {
    const marked = new Set();
    for (const run of collectPhraseWordRuns(words, phraseLists)) {
      for (const index of run) marked.add(index);
    }
    return marked;
  }

  global.YTLR_TOKENIZER = {
    MAX_PHRASE_CHARS,
    normalizeLang,
    normalizeLookupWord,
    normalizeJaLookupWord,
    tokenizeText,
    renderTokenizedFragment,
    splitPhraseWords,
    countPhraseWords,
    normalizeSelectedPhrase,
    getSavedPhraseWordLists,
    collectPhraseWordRuns,
    collectPhraseWordIndexes
  };
})(typeof globalThis !== 'undefined' ? globalThis : window);
