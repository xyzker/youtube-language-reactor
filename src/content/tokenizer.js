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

  global.YTLR_TOKENIZER = {
    normalizeLookupWord,
    tokenizeText,
    renderTokenizedFragment
  };
})(typeof globalThis !== 'undefined' ? globalThis : window);
