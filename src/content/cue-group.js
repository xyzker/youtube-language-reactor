(function (global) {
  'use strict';

  // YouTube captions (especially auto-generated ASR) arrive as very short
  // fragments: one clause per cue, sometimes only one or two words. Rendering
  // each fragment on its own leaves a narrow subtitle box that fills a small
  // part of the player. This module merges neighbouring cues into longer,
  // readable lines while keeping sentence boundaries and silences intact.
  //
  // Japanese needs its own numbers and joins: no spaces between words, roughly
  // two characters per English word, and 「。！？」 sentence endings. Korean is
  // spaced like English but packs more meaning per character, so it gets its
  // own character budgets while keeping the regular space-joining rules.
  const DEFAULTS = Object.freeze({
    minChars: 26, // a line shorter than this keeps absorbing neighbours
    targetChars: 56, // once reached, a sentence end is a good place to stop
    sentenceStopChars: 56, // stop merging once this long and the sentence ended
    softMaxChars: 68, // normal upper bound while a sentence is still running
    hardMaxChars: 82, // absolute cap when a short line has to be rescued
    maxGapMs: 900, // merge across silences up to this long
    orphanGapMs: 1500, // a 1-2 word line may bridge a slightly longer pause
    maxSpanMs: 15000, // never keep one grouped line on screen longer than this
    minWords: 3
  });

  const LANG_DEFAULTS = Object.freeze({
    en: {},
    // Japanese packs a whole sentence into ~20 characters, so the limits are
    // smaller and a finished sentence (。) is a hard line break. These are
    // still roughly three-fifths of the player width.
    ja: Object.freeze({
      minChars: 10,
      targetChars: 28,
      sentenceStopChars: 14,
      softMaxChars: 34,
      hardMaxChars: 46,
      minWords: 3
    }),
    // Korean eojeols are spaced but shorter than English words; a 30-45
    // character line holds roughly one spoken sentence at the same width.
    ko: Object.freeze({
      minChars: 14,
      targetChars: 36,
      sentenceStopChars: 30,
      softMaxChars: 44,
      hardMaxChars: 58,
      minWords: 3
    })
  });

  const SENTENCE_BREAK_RE = /[.!?…]+["'”’)\]]*(?=\s+|$)/g;
  const JA_SENTENCE_BREAK_RE = /[。．！？!?…]+[」』）】”’"']*/g;
  // Korean uses ASCII sentence punctuation like English, with occasional
  // full-width marks; it still gets the space-aware boundary check.
  const KO_SENTENCE_BREAK_RE = /[.!?…。！？]+["'”’)\]]*(?=\s+|$)/g;
  const JA_CLAUSE_BREAK_RE = /[、，,]/;
  const ABBREVIATIONS = new Set([
    'mr',
    'mrs',
    'ms',
    'dr',
    'prof',
    'sr',
    'jr',
    'st',
    'vs',
    'etc',
    'eg',
    'ie',
    'fig',
    'approx',
    'inc',
    'ltd',
    'dept'
  ]);

  function normalizeLang(lang) {
    if (lang === 'ja') return 'ja';
    if (lang === 'ko') return 'ko';
    return 'en';
  }

  function normalizeSpace(text) {
    return String(text || '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function countWords(text, lang) {
    const str = String(text || '');
    const langId = normalizeLang(lang);
    if (langId === 'ja') {
      const ja = global.YTLR_JA;
      return ja ? ja.countWords(str) : str.trim().length > 0 ? 1 : 0;
    }
    if (langId === 'ko') {
      const ko = global.YTLR_KO;
      if (ko) return ko.countWords(str);
      return str.trim() ? str.trim().split(/\s+/).length : 0;
    }
    const matches = str.match(/[A-Za-z0-9]+(?:['’][A-Za-z0-9]+)*/g);
    return matches ? matches.length : 0;
  }

  function endsSentence(text, lang) {
    const str = String(text || '').trim();
    const langId = normalizeLang(lang);
    if (langId === 'ja') {
      return /[。．！？!?…][」』）】”’"']*$/.test(str);
    }
    if (langId === 'ko') {
      return /[.!?…。！？]["'”’)\]]*$/.test(str);
    }
    return /[.!?…]["'”’)\]]*$/.test(str);
  }

  function isAbbreviation(token) {
    const cleaned = String(token || '').replace(/[^A-Za-z.]/g, '').toLowerCase();
    if (!cleaned) return false;
    // Single initials ("J.") and dotted abbreviations ("e.g.", "U.S.") never
    // end a sentence by themselves.
    if (cleaned.replace(/\./g, '').length <= 1) return true;
    if (cleaned.includes('.')) return true;
    return ABBREVIATIONS.has(cleaned);
  }

  function isSentenceBoundary(text, match) {
    const punct = match[0];
    if (/[?!…]/.test(punct)) return true;

    const before = text.slice(0, match.index);
    const after = text.slice(match.index + punct.length);
    const nextChar = (after.match(/\S/) || [''])[0];

    const prevToken = (before.match(/([A-Za-z][A-Za-z.]*)[^A-Za-z.]*$/) || [])[1] || '';
    if (prevToken && isAbbreviation(prevToken)) return false;

    if (!nextChar) return true;
    // Lowercase continuation ("e.g. the", "vs. the") is not a new sentence.
    if (/[a-z]/.test(nextChar)) return false;
    return true;
  }

  // Japanese has no spaces, so a long sentence is chunked by character budget,
  // preferring to stop right after a clause mark (、) or a particle boundary.
  function chunkJapanese(part, softMaxChars) {
    if (part.length <= softMaxChars) return [part];
    const pieces = [];
    let rest = part;
    while (rest.length > softMaxChars) {
      let cut = -1;
      for (let i = softMaxChars; i >= Math.max(1, Math.floor(softMaxChars * 0.45)); i -= 1) {
        if (JA_CLAUSE_BREAK_RE.test(rest[i - 1])) {
          cut = i;
          break;
        }
      }
      if (cut < 0) cut = softMaxChars;
      pieces.push(rest.slice(0, cut).trim());
      rest = rest.slice(cut).trim();
    }
    if (rest) pieces.push(rest);
    return pieces;
  }

  // Splits one cue into sentence-sized units, distributing the cue's time over
  // the pieces proportionally. A single sentence that is still too long is
  // chunked at word boundaries so the overlay never needs more than two lines.
  function splitCueIntoUnits(cue, softMaxChars, lang) {
    const langId = normalizeLang(lang);
    const text = normalizeSpace(cue.text);
    if (!text) return [];

    const startMs = Math.max(0, Math.round(cue.startMs));
    const endMs = Math.max(startMs + 200, Math.round(cue.endMs));

    const parts = [];
    let cursor = 0;
    const re = new RegExp(
      langId === 'ja'
        ? JA_SENTENCE_BREAK_RE.source
        : langId === 'ko'
          ? KO_SENTENCE_BREAK_RE.source
          : SENTENCE_BREAK_RE.source,
      'g'
    );
    let match;
    while ((match = re.exec(text)) !== null) {
      if (langId !== 'ja' && !isSentenceBoundary(text, match)) continue;
      const end = match.index + match[0].length;
      const part = text.slice(cursor, end).trim();
      if (part) parts.push(part);
      cursor = end;
    }
    const tail = text.slice(cursor).trim();
    if (tail) parts.push(tail);
    if (parts.length === 0) parts.push(text);

    const pieces = [];
    for (const part of parts) {
      if (part.length <= softMaxChars) {
        pieces.push(part);
        continue;
      }
      if (langId === 'ja') {
        pieces.push(...chunkJapanese(part, softMaxChars));
        continue;
      }
      // Balance the chunks instead of filling each one to the brim, so a long
      // sentence does not end with a stub line (e.g. 68+68+24).
      const words = part.split(/\s+/).filter(Boolean);
      const pieceCount = Math.ceil(part.length / softMaxChars);
      const budget = Math.ceil(part.length / pieceCount);
      let chunk = '';
      for (const word of words) {
        if (chunk && chunk.length + 1 + word.length > budget) {
          pieces.push(chunk);
          chunk = word;
        } else {
          chunk = chunk ? `${chunk} ${word}` : word;
        }
      }
      if (chunk) pieces.push(chunk);
    }

    if (pieces.length <= 1) {
      return [{ startMs, endMs, text }];
    }

    const totalChars = pieces.reduce((sum, piece) => sum + piece.length, 0) || 1;
    const duration = Math.max(300, endMs - startMs);
    const units = [];
    let t = startMs;
    for (let i = 0; i < pieces.length; i++) {
      const isLast = i === pieces.length - 1;
      const share = (pieces[i].length / totalChars) * duration;
      const pieceEnd = isLast ? endMs : Math.round(t + share);
      units.push({
        startMs: Math.round(t),
        endMs: Math.max(Math.round(t) + 200, Math.round(pieceEnd)),
        text: pieces[i]
      });
      t = pieceEnd;
    }
    return units;
  }

  // Joins two cue texts, trimming a repeated head/tail. Rolling ASR captions
  // repeat the previous line inside the next cue, so naive concatenation would
  // duplicate words.
  function mergeText(a, b, lang) {
    const left = normalizeSpace(a);
    const right = normalizeSpace(b);
    if (!left) return right;
    if (!right) return left;

    if (normalizeLang(lang) === 'ja') {
      const maxOverlap = Math.min(left.length, right.length, 14);
      for (let k = maxOverlap; k > 0; k--) {
        if (left.slice(-k) === right.slice(0, k)) {
          return normalizeSpace(left + right.slice(k));
        }
      }
      return normalizeSpace(left + right);
    }

    const leftWords = left.split(' ');
    const rightWords = right.split(' ');
    const maxOverlap = Math.min(leftWords.length, rightWords.length, 12);
    for (let k = maxOverlap; k > 0; k--) {
      const leftTail = leftWords.slice(-k).join(' ').toLowerCase();
      const rightHead = rightWords.slice(0, k).join(' ').toLowerCase();
      if (leftTail === rightHead) {
        return normalizeSpace(leftWords.concat(rightWords.slice(k)).join(' '));
      }
    }
    return normalizeSpace(`${left} ${right}`);
  }

  function isOrphan(group, opts, lang) {
    return countWords(group.text, lang) <= 2 || group.text.length < opts.minChars;
  }

  // Speaker-change markers (">>") and sound tags ("[Music]", "♪") carry no
  // sentence content; folding them into a neighbouring line reads badly.
  function isSpeakerMarkerOnly(text) {
    return /^[>»\-–—]+$/.test(normalizeSpace(text));
  }

  function isSoundTagOnly(text) {
    const trimmed = normalizeSpace(text);
    return (
      /^\[[\s\S]*\]$/.test(trimmed) ||
      /^[（(【][\s\S]*[）)】]$/.test(trimmed) ||
      /^[♪♫][♪♫\s]*$/.test(trimmed)
    );
  }

  function isDecorationOnly(text) {
    return isSpeakerMarkerOnly(text) || isSoundTagOnly(text);
  }

  function createGroup(unit) {
    return {
      startMs: unit.startMs,
      endMs: unit.endMs,
      text: unit.text
    };
  }

  function groupCues(rawCues, options) {
    const lang = normalizeLang(options?.lang);
    const opts = Object.assign({}, DEFAULTS, LANG_DEFAULTS[lang], options || {});
    const input = Array.isArray(rawCues) ? rawCues : [];

    const units = [];
    for (const cue of input) {
      if (!cue || typeof cue.text !== 'string' || !Number.isFinite(cue.startMs)) continue;
      const startMs = Math.max(0, Math.round(cue.startMs));
      const rawEnd = Number.isFinite(cue.endMs) ? cue.endMs : cue.startMs + 2000;
      const clipped = {
        startMs,
        endMs: Math.max(startMs + 200, Math.round(rawEnd)),
        text: cue.text
      };
      units.push(...splitCueIntoUnits(clipped, opts.softMaxChars, lang));
    }

    if (units.length === 0) return [];

    units.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);

    // First pass: pack neighbouring units into lines of roughly the target
    // width (about three-fifths of the player).
    const groups = [];
    let current = null;
    for (const unit of units) {
      if (!current) {
        current = createGroup(unit);
        continue;
      }

      const gap = unit.startMs - current.endMs;
      const span = Math.max(current.endMs, unit.endMs) - current.startMs;
      // Measure the text after trimming a repeated rolling-caption head so an
      // overlapping ASR cue still merges into the line that already contains it.
      const mergedText = mergeText(current.text, unit.text, lang);
      const joinedLength = mergedText.length;
      const complete = endsSentence(current.text, lang);
      const tooShort =
        current.text.length < opts.minChars || countWords(current.text, lang) < opts.minWords;

      let take = false;
      if (gap <= opts.maxGapMs && span <= opts.maxSpanMs) {
        if (isSoundTagOnly(current.text) || isSoundTagOnly(unit.text) || isSpeakerMarkerOnly(unit.text)) {
          // Keep "[Music]"-style tags on their own line and place a speaker
          // change marker at the start of the next line, not the end of this one.
          take = false;
        } else if (complete && current.text.length >= opts.sentenceStopChars) {
          // A full-length sentence is a natural line ending.
          take = false;
        } else if (joinedLength <= opts.softMaxChars) {
          take = true;
        } else {
          // Only exceed the soft limit to rescue a one/two-word line.
          take = tooShort && joinedLength <= opts.hardMaxChars;
        }
      }

      if (take) {
        current.text = mergedText;
        current.endMs = Math.max(current.endMs, unit.endMs);
      } else {
        groups.push(current);
        current = createGroup(unit);
      }
    }
    if (current) groups.push(current);

    // Second pass: fold 1-2 word groups into a neighbour so no line shows a
    // lonely word or two.
    const result = [];
    for (let i = 0; i < groups.length; i++) {
      const group = groups[i];
      if (groups.length === 1 || !isOrphan(group, opts, lang) || isDecorationOnly(group.text)) {
        result.push(group);
        continue;
      }

      const prev = result[result.length - 1];
      const next = groups[i + 1];
      const prevGap = prev ? group.startMs - prev.endMs : Infinity;
      const nextGap = next ? next.startMs - group.endMs : Infinity;
      const prevFits = prev
        ? prev.text.length + group.text.length <= opts.hardMaxChars &&
          group.endMs - prev.startMs <= opts.maxSpanMs
        : false;
      const nextFits = next
        ? next.text.length + group.text.length <= opts.hardMaxChars &&
          next.endMs - group.startMs <= opts.maxSpanMs
        : false;
      const canJoinPrev = prevFits && prevGap <= opts.orphanGapMs;
      const canJoinNext = nextFits && nextGap <= opts.orphanGapMs;

      if (canJoinPrev && (!canJoinNext || prev.text.length <= next.text.length)) {
        prev.text = mergeText(prev.text, group.text, lang);
        prev.endMs = Math.max(prev.endMs, group.endMs);
      } else if (canJoinNext) {
        group.text = mergeText(group.text, next.text, lang);
        group.endMs = Math.max(group.endMs, next.endMs);
        result.push(group);
        i++;
      } else {
        result.push(group);
      }
    }

    // Keep the timeline monotonic: a grouped line must not overlap the next one.
    for (let i = 0; i < result.length - 1; i++) {
      const curr = result[i];
      const next = result[i + 1];
      if (next.startMs > curr.startMs && curr.endMs > next.startMs) {
        curr.endMs = Math.max(curr.startMs + 150, next.startMs);
      }
    }

    return result;
  }

  global.YTLR_CUE_GROUP = {
    DEFAULTS,
    LANG_DEFAULTS,
    groupCues,
    mergeText,
    splitCueIntoUnits,
    endsSentence,
    countWords
  };
})(typeof globalThis !== 'undefined' ? globalThis : window);
