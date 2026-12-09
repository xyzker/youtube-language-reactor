(function (global) {
  'use strict';

  const WORD_RE = /([A-Za-z]+(?:['’][A-Za-z]+)*(?:-[A-Za-z]+)*)/g;

  function normalizeLookupWord(raw) {
    if (!raw || typeof raw !== 'string') return '';
    return raw
      .replace(/’/g, "'")
      .replace(/^[^A-Za-z]+|[^A-Za-z]+$/g, '')
      .toLowerCase();
  }

  function tokenizeText(text) {
    if (!text || typeof text !== 'string') return [];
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

  function renderTokenizedFragment(text, options) {
    const frag = document.createDocumentFragment();
    const tokens = tokenizeText(text);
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

  const PHRASE_WORD_RE = /[A-Za-z]+(?:['’][A-Za-z]+)*(?:-[A-Za-z]+)*/g;

  function splitPhraseWords(text) {
    if (!text || typeof text !== 'string') return [];
    const matches = text.match(PHRASE_WORD_RE) || [];
    const words = [];
    for (const match of matches) {
      const normalized = normalizeLookupWord(match);
      if (normalized) words.push(normalized);
    }
    return words;
  }

  // Vocabulary keys are stored exactly as the user selected them, e.g. "a little
  // bit" or "take, off". Only multi-word keys become phrase match lists; single
  // words stay plain set membership in the caller.
  function getSavedPhraseWordLists(savedWords) {
    const lists = [];
    if (!savedWords) return lists;
    for (const key of savedWords) {
      if (!key || typeof key !== 'string') continue;
      const words = splitPhraseWords(key);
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
    normalizeLookupWord,
    tokenizeText,
    renderTokenizedFragment,
    splitPhraseWords,
    getSavedPhraseWordLists,
    collectPhraseWordRuns,
    collectPhraseWordIndexes
  };
})(typeof globalThis !== 'undefined' ? globalThis : window);
