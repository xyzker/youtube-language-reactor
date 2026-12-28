(function (global) {
  'use strict';

  // Korean helpers shared by the content script (subtitle tokenizing) and the
  // service worker (dictionary lookup). Korean writes spaces between eojeols,
  // so ICU segmentation already gives usable words; the hard part is that
  // particles and verb endings stay attached to the word. The helpers here
  // split a token into dictionary-form candidates (deinflection) and strip
  // particles so a hovered word such as 학교에 resolves to 학교.

  const HANGUL_RE = /[\uAC00-\uD7AF\u1100-\u11FF\u3130-\u318F]/;
  const HANGUL_GLOBAL_RE = /[\uAC00-\uD7AF\u1100-\u11FF\u3130-\u318F]/g;
  const LATIN_RE = /[A-Za-z]/;

  // Hangul syllable decomposition (Unicode conjoining jamo layout).
  const HANGUL_BASE = 0xac00;
  const HANGUL_LAST = 0xd7a3;
  const JUNG_COUNT = 21;
  const JONG_COUNT = 28;
  const JONG_RIEUL = 8;
  const JONG_NIEUN = 4;
  const JONG_DIGEUT = 7;
  const JONG_BIEUP = 17;
  const JONG_SIOT = 19;
  const JONG_SSANGSIOT = 20;
  const JONG_HIEUH = 27;

  function decomposeHangul(ch) {
    if (!ch) return null;
    const code = ch.charCodeAt(0);
    if (code < HANGUL_BASE || code > HANGUL_LAST) return null;
    const offset = code - HANGUL_BASE;
    return {
      cho: Math.floor(offset / (JUNG_COUNT * JONG_COUNT)),
      jung: Math.floor((offset % (JUNG_COUNT * JONG_COUNT)) / JONG_COUNT),
      jong: offset % JONG_COUNT
    };
  }

  function composeHangul(cho, jung, jong) {
    return String.fromCharCode(HANGUL_BASE + (cho * JUNG_COUNT + jung) * JONG_COUNT + jong);
  }

  function hasHangul(text) {
    return HANGUL_RE.test(String(text || ''));
  }

  function isKoreanText(text) {
    const s = String(text || '').trim();
    if (!s) return false;
    if (hasHangul(s)) return true;
    const hanja = (s.match(/[\u4E00-\u9FFF]/g) || []).length;
    return hanja > 0 && hanja / Math.max(1, s.replace(/\s+/g, '').length) > 0.5;
  }

  // Strip edge punctuation/spacing, same set as the Japanese helpers.
  const EDGE_PUNCT_RE =
    /^[\s、。，．,.!?！？「」『』（）()\[\]【】〈〉《》…‥·:：;；"'“”‘’~〜\-—–_/\\]+|[\s、。，．,.!?！？「」『』（）()\[\]【】〈〉《》…‥·:：;；"'“”‘’~〜\-—–_/\\]+$/gu;

  function normalizeWord(raw) {
    const s = String(raw || '')
      .normalize('NFKC')
      .replace(/\s+/g, ' ')
      .trim();
    if (!s) return '';
    return s.replace(EDGE_PUNCT_RE, '').trim();
  }

  function normalizePhrase(raw) {
    return normalizeWord(raw);
  }

  // ==================== Segmentation ====================
  let wordSegmenter = null;
  let segmenterChecked = false;

  function getWordSegmenter() {
    if (segmenterChecked) return wordSegmenter;
    segmenterChecked = true;
    try {
      if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
        wordSegmenter = new Intl.Segmenter('ko', { granularity: 'word' });
      }
    } catch (_err) {
      wordSegmenter = null;
    }
    return wordSegmenter;
  }

  function classifyChar(ch) {
    if (HANGUL_RE.test(ch)) return 'hangul';
    if (/[0-9]/.test(ch)) return 'num';
    if (/[A-Za-z]/.test(ch)) return 'latin';
    return 'other';
  }

  // Fallback tokenizer when Intl.Segmenter is unavailable: runs of Hangul,
  // Latin letters or digits become candidate words.
  function scanSegments(text) {
    const out = [];
    let run = '';
    let runKind = '';
    const flush = () => {
      if (!run) return;
      out.push({ text: run, word: runKind !== 'other' });
      run = '';
      runKind = '';
    };
    for (const ch of String(text || '')) {
      const kind = classifyChar(ch);
      if (kind === 'other') {
        flush();
        out.push({ text: ch, word: false });
        continue;
      }
      if (run && kind !== runKind) flush();
      runKind = kind;
      run += ch;
    }
    flush();
    return out;
  }

  function rawSegments(text) {
    const str = String(text || '');
    if (!str) return [];
    const seg = getWordSegmenter();
    if (!seg) return scanSegments(str);
    const out = [];
    try {
      for (const part of seg.segment(str)) {
        const piece = part.segment;
        if (!piece) continue;
        out.push({ text: piece, word: Boolean(part.isWordLike) });
      }
    } catch (_err) {
      return scanSegments(str);
    }
    return out.length > 0 ? out : scanSegments(str);
  }

  function segmentWords(text) {
    const out = [];
    for (const seg of rawSegments(text)) {
      if (!seg.text) continue;
      const word = seg.word && (HANGUL_RE.test(seg.text) || LATIN_RE.test(seg.text));
      out.push({ text: seg.text, word });
    }
    return out;
  }

  function splitWords(text) {
    return segmentWords(text)
      .filter((seg) => seg.word)
      .map((seg) => normalizeWord(seg.text))
      .filter(Boolean);
  }

  function countWords(text) {
    return segmentWords(text).filter((seg) => seg.word).length;
  }

  // ==================== De-inflection ====================
  // Endings are stripped longest first. Removing a polite ending (요) first
  // makes the remaining forms uniform: 먹었어요 -> 먹었어 -> 먹었 -> 먹 -> 먹다.
  const ENDINGS = [
    '습니다',
    '습니까',
    '십시오',
    '십시다',
    '읍시다',
    '으십시오',
    '으십시다',
    '이었습니다',
    '았습니다',
    '었습니다',
    '였습니다',
    '겠습니다',
    '이었어요',
    '았어요',
    '었어요',
    '였어요',
    '겠어요',
    '이었어',
    '았어',
    '었어',
    '였어',
    '이었다',
    '았다',
    '었다',
    '였다',
    '겠다',
    '이에요',
    '예요',
    '이야',
    '입니다',
    '입니까',
    '이었',
    '았',
    '었',
    '였',
    '으니까',
    '으려고',
    '으려면',
    '으려니',
    '으면서',
    '으세요',
    '으러',
    '으므로',
    '으니',
    '으면',
    '니까',
    '려고',
    '면서',
    '을게요',
    '을게',
    '을까요',
    '을까',
    '을래요',
    '을래',
    '을수록',
    '을지',
    '을지도',
    '겠어',
    '겠니',
    '겠죠',
    '겠지',
    '겠네요',
    '겠군요',
    '겠네',
    '세요',
    '셔요',
    '어봐요',
    '아봐요',
    '어봐',
    '아봐',
    '게요',
    '까요',
    '래요',
    '잖아요',
    '는데요',
    '더라고요',
    '다면서요',
    '건가요',
    '건데요',
    '었던',
    '았던',
    '였던',
    '지요',
    '네요',
    '군요',
    '나요',
    '잖아',
    '는데',
    '은데',
    '지만',
    '므로',
    '어서',
    '아서',
    '여서',
    '해서',
    '던데',
    '더라고',
    '다면서',
    '거예요',
    '고서',
    '도록',
    '듯이',
    '만큼',
    '대로',
    '시다',
    '요',
    '서',
    '고',
    '지',
    '면',
    '며',
    '도',
    '야',
    '어',
    '아',
    '여',
    '게',
    '까',
    '래',
    '죠',
    '니',
    '자',
    '라',
    '네',
    '는',
    '은',
    '을',
    '던',
    '채'
  ];

  // Endings that attach after the future/attributive ㄹ (할게요, 갈까요). A
  // ㄹ stem reached through these is a future modifier (할 -> 하다).
  const FUTURE_ENDINGS = new Set([
    '을게요',
    '을게',
    '을까요',
    '을까',
    '을래요',
    '을래',
    '을수록',
    '을지',
    '을지도',
    '게요',
    '게',
    '까요',
    '까',
    '래요',
    '래'
  ]);

  const STRIP_PARTICLES = [
    '에서부터',
    '으로부터',
    '에게서',
    '한테서',
    '으로서',
    '으로써',
    '이라고',
    '이라도',
    '이라서',
    '이지만',
    '이에요',
    '입니다',
    '입니까',
    '이랑',
    '하고',
    '처럼',
    '같이',
    '밖에',
    '조차',
    '마저',
    '부터',
    '까지',
    '보다',
    '에서',
    '에게',
    '한테',
    '께서',
    '으로',
    '이란',
    '라는',
    '이다',
    '인데',
    '인지',
    '이고',
    '이면',
    '이야',
    '예요',
    '께',
    '은',
    '는',
    '이',
    '가',
    '을',
    '를',
    '에',
    '의',
    '도',
    '만',
    '로',
    '와',
    '과',
    '나',
    '이나',
    '야',
    '아'
  ];

  // Contracted final vowel -> the stem vowel it was made from.
  // ㅘ = ㅗ + ㅏ (봐 -> 보), ㅝ = ㅜ + ㅓ (배워 -> 배우), ㅕ = ㅣ + ㅓ (마셔 -> 마시).
  const VOWEL_CONTRACTION_BASE = {
    9: 8, // ㅘ -> ㅗ
    10: 11, // ㅙ -> ㅚ (돼 -> 되)
    11: 8, // ㅚ -> ㅗ
    14: 13, // ㅝ -> ㅜ
    15: 13, // ㅞ -> ㅜ
    16: 13, // ㅟ -> ㅜ
    6: 20, // ㅕ -> ㅣ
    7: 20, // ㅖ -> ㅣ
    19: 18 // ㅢ -> ㅡ
  };

  function pushBase(out, value) {
    if (!value || value.length < 2) return;
    if (!value.endsWith('다')) return;
    if (!out.includes(value)) out.push(value);
  }

  // A one-syllable ending (요, 어, 해…) is never a bare stem on its own.
  function isBareStemLike(form) {
    if (!form || form.length < 1) return false;
    return !/[요어아여해했겠었았였]$/.test(form);
  }

  // Verbs whose honorific 시 form is common in subtitles. For 주셔/주신/주실
  // both 주다 and 주시다 are dictionary-shaped, and the honorific base is the
  // useful meaning (마시다 is not built on 마다, so it is not in this list).
  const HONORIFIC_BASES = new Set([
    '주다',
    '보다',
    '하다',
    '가다',
    '오다',
    '있다',
    '없다',
    '계시다',
    '받다',
    '먹다',
    '읽다',
    '쓰다',
    '듣다',
    '살다'
  ]);

  // Strong derivation handles sound changes and contractions visible on the
  // surface itself: 갔 -> 가, 배워 -> 배우, 몰라 -> 모르, 추워 -> 춥. [next]
  // collects forms that still need stripping (e.g. 갔 -> 가 -> 가다).
  function deriveStrong(form, out, next, preferLRStem = false) {
    const last = form[form.length - 1];
    const prefix = form.slice(0, -1);
    const info = decomposeHangul(last);
    if (last === '다') return;

    // 하다 contractions: 사랑해 -> 사랑하다, 사랑했 -> 사랑하다,
    // 사랑하 -> 사랑하다, 사랑하여 -> 사랑하다.
    if (last === '하' || last === '해' || last === '했') {
      pushBase(out, (prefix || '') + '하다');
      return;
    }
    // Honorific 시: 주셔 -> 주다 (and 주시다 later from the vowel rule),
    // 주신 -> 주다, 주실 -> 주다; 마셔 still gives 마시다.
    if (last === '시' || last === '셔' || last === '신' || last === '실') {
      const honorificBase = prefix + '다';
      if (HONORIFIC_BASES.has(honorificBase)) pushBase(out, honorificBase);
    }
    if (form.endsWith('하여')) {
      pushBase(out, form.slice(0, -2) + '하다');
      return;
    }
    if (!info) return;

    // Past tense ㅆ as its own syllable or as a final consonant:
    // 먹었 -> 먹, 갔 -> 가, 배웠 -> 배워.
    if (last === '었' || last === '았' || last === '였') {
      if (prefix) next.push(prefix);
      return;
    }
    if (info.jong === JONG_SSANGSIOT && info.jung !== 20) {
      // ㅣ + ㅆ (있) is a stem, not a past ending.
      const open = prefix + composeHangul(info.cho, info.jung, 0);
      if (open) next.push(open);
      return;
    }

    // ㅂ irregular: 추워 -> 춥다, 고마워 -> 고맙다, 도와 -> 돕다.
    if ((last === '워' || last === '와') && prefix) {
      const prevInfo = decomposeHangul(prefix[prefix.length - 1]);
      if (prevInfo && prevInfo.jong === 0) {
        const fixedPrev = composeHangul(prevInfo.cho, prevInfo.jung, JONG_BIEUP);
        pushBase(out, prefix.slice(0, -1) + fixedPrev + '다');
      }
    }

    // 르 irregular: 몰라 -> 모르다, 빨라 -> 빠르다.
    if ((last === '라' || last === '러') && prefix) {
      const prevInfo = decomposeHangul(prefix[prefix.length - 1]);
      if (prevInfo && prevInfo.jong === JONG_RIEUL) {
        const open = composeHangul(prevInfo.cho, prevInfo.jung, 0);
        pushBase(out, prefix.slice(0, -1) + open + '르다');
      }
    }

    // ㅎ irregular: 그래 -> 그렇다, 빨개 -> 빨갛다, 하얘 -> 하얗다.
    if (info.jong === 0 && (info.jung === 1 || info.jung === 3)) {
      const vowels = info.jung === 1 ? [0, 4] : [2];
      for (const vowel of vowels) {
        pushBase(out, prefix + composeHangul(info.cho, vowel, JONG_HIEUH) + '다');
      }
    }

    if (info.jong === 0) {
      // ㅡ irregular: 예뻐 -> 예쁘다, 아파 -> 아프다. Single-syllable stems
      // (가, 서, 써) are handled in deriveWeak so regular 가다 comes first.
      if (form.length > 1 && (info.jung === 0 || info.jung === 4) && last !== '아' && last !== '어') {
        pushBase(out, prefix + composeHangul(info.cho, 18, 0) + '다');
      }
      // Vowel contraction: 봐 -> 보다, 배워 -> 배우다, 마셔 -> 마시다, 돼 -> 되다.
      const stemVowel = VOWEL_CONTRACTION_BASE[info.jung];
      if (stemVowel != null) {
        pushBase(out, prefix + composeHangul(info.cho, stemVowel, 0) + '다');
      }
    }

    // Future/attributive ㄹ and ㄴ: 할 -> 하다, 갈 -> 가다, 간 -> 가다, 한 -> 하다.
    if (info.jong === JONG_RIEUL) {
      const open = prefix + composeHangul(info.cho, info.jung, 0);
      const irregular = prefix + composeHangul(info.cho, info.jung, JONG_DIGEUT) + '다';
      // A final ㄹ after ㅏ/ㅗ/ㅜ on a bare/future form is usually a future
      // modifier (할 -> 하다, 갈 -> 가다, 배울 -> 배우다). A ㄹ stem reached
      // through a vowel ending is the stem itself (살아요 -> 살다, 물어요 -> 묻다).
      const preferOpen =
        !preferLRStem && (info.jung === 0 || info.jung === 8 || info.jung === 13);
      if (preferOpen) {
        pushBase(out, open + '다');
        // ㄷ irregular before the regular form: 걸어요 -> 걷다, 들어요 -> 듣다.
        pushBase(out, irregular);
        pushBase(out, form + '다');
      } else if (preferLRStem) {
        pushBase(out, irregular);
        pushBase(out, form + '다');
        pushBase(out, open + '다');
      } else {
        pushBase(out, irregular);
        pushBase(out, form + '다');
        pushBase(out, open + '다');
      }
    }
    if (info.jong === JONG_NIEUN) {
      const open = prefix + composeHangul(info.cho, info.jung, 0);
      pushBase(out, open + '다');
    }
  }

  // Common ㅅ-irregular dictionary forms (짓다, 낫다, 잇다…). Only these are
  // guessed from their vowel stems, so 있어요 resolves to 있다, never 잇다.
  const SIOT_IRREGULAR_FORMS = new Set([
    '짓다',
    '낫다',
    '긋다',
    '잇다',
    '젓다',
    '붓다',
    '젖다',
    '긋다',
    '낫다'
  ]);

  // Weak derivation runs only on forms with no ending left to strip. It adds
  // ㅅ irregular forms (지 -> 짓다) before the generic stem + 다 (먹 -> 먹다,
  // 가 -> 가다).
  function deriveWeak(form, out) {
    if (!form) return;
    if (form.endsWith('다')) {
      pushBase(out, form);
      return;
    }
    const last = form[form.length - 1];
    const info = decomposeHangul(last);
    if (!info) return;
    if (info.jong === 0 && isBareStemLike(form)) {
      const siotForm = form.slice(0, -1) + composeHangul(info.cho, info.jung, JONG_SIOT) + '다';
      if (SIOT_IRREGULAR_FORMS.has(siotForm)) pushBase(out, siotForm);
    }
    if (isBareStemLike(form)) {
      pushBase(out, form + '다');
    }
    if (form.length === 1 && info.jong === 0 && info.jung === 4 && last !== '어') {
      pushBase(out, composeHangul(info.cho, 18, 0) + '다');
    }
  }

  function strippedForms(form) {
    // Each result carries whether it came from a future/attributive ending, so
    // a trailing ㄹ can be read as a future modifier (할게요 -> 하다) or as
    // the stem itself (살아요 -> 살다).
    const out = [];
    const push = (value, future = false) => {
      if (!value || value.length < 1) return;
      const existing = out.find((item) => item.value === value);
      if (existing) {
        if (future) existing.future = true;
        return;
      }
      out.push({ value, future });
    };
    if (form.endsWith('다') && form.length > 1) push(form.slice(0, -1));
    if (form.endsWith('요') && form.length > 1) push(form.slice(0, -1));

    for (const ending of ENDINGS) {
      if (ending === '요') continue;
      if (form.endsWith(ending) && form.length > ending.length) {
        push(form.slice(0, -ending.length), FUTURE_ENDINGS.has(ending));
      }
    }

    // 니다/니까 after a vowel stem is ㅂ + 니다: 합니다 -> 하다, 갑니다 -> 가다.
    const longerFormal =
      form.endsWith('습니다') ||
      form.endsWith('습니까') ||
      form.endsWith('입니다') ||
      form.endsWith('입니까') ||
      form.endsWith('읍시다') ||
      form.endsWith('십시다');
    if (!longerFormal && (form.endsWith('니다') || form.endsWith('니까'))) {
      const before = form.slice(0, -2);
      if (before) {
        const bi = decomposeHangul(before[before.length - 1]);
        if (bi && bi.jong === JONG_BIEUP) {
          push(before.slice(0, -1) + composeHangul(bi.cho, bi.jung, 0));
        }
        push(before);
      }
    }
    if (!longerFormal && form.endsWith('시다') && form.length > 2) {
      const before = form.slice(0, -2);
      const bi = decomposeHangul(before[before.length - 1]);
      if (bi && bi.jong === JONG_BIEUP) {
        push(before.slice(0, -1) + composeHangul(bi.cho, bi.jung, 0));
      }
      push(before);
    }
    return out;
  }

  function deinflect(raw, maxDepth = 4) {
    const start = normalizeWord(raw);
    const out = [];
    if (!start) return out;
    if (start.endsWith('다')) out.push(start);

    const seen = new Set();
    const walk = (form, depth, preferLRStem = false) => {
      if (!form || depth > maxDepth) return;
      const visitKey = `${preferLRStem ? 'r' : 'f'}:${form}`;
      if (seen.has(visitKey)) return;
      seen.add(visitKey);
      const next = [];
      deriveStrong(form, out, next, preferLRStem);
      const stripped = strippedForms(form);
      for (const base of next) walk(base, depth + 1, preferLRStem);
      for (const item of stripped) walk(item.value, depth + 1, !item.future);
      if (stripped.length === 0) {
        deriveWeak(form, out);
      }
    };
    walk(start, 0, false);
    return out.filter((value, index) => out.indexOf(value) === index);
  }

  // True when a token ends with a Korean verb/adjective ending. Used to
  // double-check the dictionary's own lemmatization (it sometimes strips
  // 살아요 to the noun 살 instead of the verb 살다).
  const CONJUGATED_END_RE =
    /(?:요|다|까|죠|네|군|군요|나요|는데|은데|지만|면서|으니까|니까|습니다|니다|습니까|겠|었|았|였|해|어|아|여|게|지|고|서|면|며|도록|러|려고|던|든지|거나)$/;

  function isConjugatedForm(raw) {
    const word = normalizeWord(raw);
    if (!word || word.length < 2) return false;
    if (word.endsWith('다') && word.length <= 2) return false;
    return CONJUGATED_END_RE.test(word);
  }

  // Strip a trailing particle from a noun: 학교에 -> 학교, 사람이 -> 사람.
  function stripParticles(raw) {
    const word = normalizeWord(raw);
    const out = [];
    if (!word) return out;
    for (const particle of STRIP_PARTICLES) {
      if (word.length <= particle.length) continue;
      if (!word.endsWith(particle)) continue;
      const stem = word.slice(0, -particle.length);
      if (stem && !out.includes(stem)) out.push(stem);
    }
    return out;
  }

  // ==================== Grammar glossary ====================
  // Particles and the most common conjugated function words answer from a
  // built-in glossary, because a dictionary only has unrelated homographs for
  // many of them (해 -> 海, 도 -> 道, 이 -> 牙/齒).
  const GLOSSARY = Object.create(null);

  function addGlossary(pos, words, meanings) {
    for (const word of String(words).split(/\s+/)) {
      if (!word) continue;
      GLOSSARY[word] = { pos, meanings: meanings.slice() };
    }
  }

  addGlossary('助词', '은 는', ['主题/对比助词']);
  addGlossary('助词', '이', ['主格助词', '这（冠形词）']);
  addGlossary('助词', '가', ['主格助词', '去（가다 的词干）']);
  addGlossary('助词', '을 를', ['宾格助词']);
  addGlossary('助词', '에', ['地点、时间、方向、对象助词']);
  addGlossary('助词', '에서', ['从……；在……']);
  addGlossary('助词', '에게 한테', ['给……；对……']);
  addGlossary('助词', '께', ['给……；对……（敬语）']);
  addGlossary('助词', '의', ['……的']);
  addGlossary('助词', '도', ['也；连']);
  addGlossary('助词', '만', ['只，仅仅']);
  addGlossary('助词', '와 과', ['和，与']);
  addGlossary('助词', '하고', ['和；做（口语）']);
  addGlossary('助词', '이랑 랑', ['和……（口语）']);
  addGlossary('助词', '로 으로', ['往、向；用；作为']);
  addGlossary('助词', '부터', ['从……开始']);
  addGlossary('助词', '까지', ['到……为止']);
  addGlossary('助词', '보다', ['比……更', '看（보다 的词干）']);
  addGlossary('助词', '처럼 같이', ['像……一样']);
  addGlossary('助词', '마다', ['每……']);
  addGlossary('助词', '밖에', ['只……（后接否定）']);
  addGlossary('助词', '조차 마저', ['连……也']);
  addGlossary('助词', '이나 나', ['或者；多达']);
  addGlossary('助词', '이란 란', ['所谓……；……这样的']);
  addGlossary('依存名词', '대로', ['按照……；一……就……']);
  addGlossary('依存名词', '만큼', ['达到……的程度']);
  addGlossary('依存名词', '듯 듯이', ['好像……']);
  addGlossary('依存名词', '것 거', ['东西；事情']);
  addGlossary('依存名词', '수', ['可能；方法']);
  addGlossary('依存名词', '때', ['时候']);
  addGlossary('依存名词', '동안', ['期间']);
  addGlossary('依存名词', '후', ['后，之后']);
  addGlossary('依存名词', '전', ['前，之前']);
  addGlossary('依存名词', '곳', ['地方']);
  addGlossary('依存名词', '분', ['位（敬语）；分']);
  addGlossary('连词', '그리고', ['而且，然后']);
  addGlossary('连词', '그래서', ['所以']);
  addGlossary('连词', '그런데', ['但是，不过']);
  addGlossary('连词', '하지만', ['但是']);
  addGlossary('连词', '그러면 그럼', ['那么']);
  addGlossary('连词', '그래도', ['即便如此']);
  addGlossary('连词', '왜냐하면', ['因为']);
  addGlossary('连接词尾', '고', ['并且；……以后']);
  addGlossary('连接词尾', '지만', ['虽然……但是']);
  addGlossary('连接词尾', '면 으면', ['如果……就……']);
  addGlossary('连接词尾', '니까 으니까', ['因为……所以……']);
  addGlossary('连接词尾', '서 아서 어서 여서 해서', ['因为……所以……；……后']);
  addGlossary('连接词尾', '는데 은데 인데', ['……但是；……而且']);
  addGlossary('连接词尾', '도록', ['为了使……；以至于']);
  addGlossary('否定', '지', ['不（否定）']);
  addGlossary('副词', '안', ['不（否定副词）']);
  addGlossary('副词', '못', ['不能；没能']);
  addGlossary('副词', '잘', ['好好地；擅长']);
  addGlossary('副词', '더', ['更，再']);
  addGlossary('副词', '또', ['又，再']);
  addGlossary('副词', '너무', ['太，过于']);
  addGlossary('副词', '아주', ['非常']);
  addGlossary('副词', '정말', ['真的']);
  addGlossary('副词', '진짜', ['真的（口语）']);
  addGlossary('副词', '그냥', ['就，只是']);
  addGlossary('副词', '지금 이제', ['现在']);
  addGlossary('副词', '아직', ['还，尚未']);
  addGlossary('副词', '이미 벌써', ['已经']);
  addGlossary('副词', '다시', ['再次']);
  addGlossary('副词', '혼자', ['独自']);
  addGlossary('副词', '먼저', ['首先']);
  addGlossary('名词', '오늘', ['今天']);
  addGlossary('名词', '어제', ['昨天']);
  addGlossary('名词', '내일', ['明天']);
  addGlossary('名词', '사람', ['人']);
  addGlossary('名词', '시간', ['时间']);
  addGlossary('代词', '나', ['我（半语）']);
  addGlossary('代词', '저', ['我（谦语）', '那个（저것 的缩写）']);
  addGlossary('代词', '너', ['你（半语）']);
  addGlossary('代词', '우리', ['我们']);
  addGlossary('代词', '저희', ['我们（谦语）']);
  addGlossary('代词', '그', ['他；那个']);
  addGlossary('代词', '그녀', ['她']);
  addGlossary('代词', '이것 이거', ['这个']);
  addGlossary('代词', '그것 그거', ['那个']);
  addGlossary('代词', '저것 저거', ['那个（远处）']);
  addGlossary('代词', '여기', ['这里']);
  addGlossary('代词', '거기', ['那里']);
  addGlossary('代词', '저기', ['那里（远处）']);
  addGlossary('代词', '누구', ['谁']);
  addGlossary('代词', '무엇 뭐', ['什么']);
  addGlossary('代词', '언제', ['什么时候']);
  addGlossary('代词', '어디', ['哪里']);
  addGlossary('代词', '왜', ['为什么']);
  addGlossary('代词', '어떻게', ['怎样']);
  addGlossary('代词', '어떤', ['什么样的']);
  addGlossary('代词', '제 내', ['我的']);
  addGlossary('代词', '제가 내가', ['我（主格）']);
  addGlossary('代词', '네가 니가', ['你（主格）']);
  addGlossary('数词', '하나 둘 셋 넷 다섯 여섯 일곱 여덟 아홉 열', ['一 到 十（固有数词）']);
  addGlossary('数词', '몇', ['几，多少']);
  addGlossary('数词', '얼마', ['多少（钱）']);

  addGlossary('动词', '하다 해 해요 합니다 합니까', ['做，干']);
  addGlossary('动词', '했어요 했어 했다 했습니다', ['做了（하다 的过去式）']);
  addGlossary('动词', '하는 할 한 하고 해서 하면 하세요 하지 해라 하자', ['做（하다 的活用形）']);
  addGlossary('动词', '있다 있어 있어요 있습니다 있는 있을 있고 있어서 있으면', ['有；在']);
  addGlossary('动词', '있었어요 있었다', ['有过；曾在']);
  addGlossary('动词', '없다 없어 없어요 없습니다 없는 없을 없고 없어서 없으면', ['没有；不在']);
  addGlossary('动词', '없었어요 없었다', ['没有过；曾不在']);
  addGlossary('动词', '되다 돼 돼요 됩니다 되는 될 되면 되고 되어 되어서', ['成为；可以；变成']);
  addGlossary('动词', '됐어요 됐다 됐어', ['成了；好了（되다 的过去式）']);
  addGlossary('动词', '아니다 아니에요 아니야 아닙니다 아니라 아니고 아니면', ['不是']);
  addGlossary('动词', '좋다 좋아 좋아요 좋습니다 좋은 좋을 좋고 좋아서 좋으면', ['好；喜欢']);
  addGlossary('形容词', '좋았어요 좋았다 좋겠어요', ['很好；曾经很好']);
  addGlossary('形容词', '많다 많아 많아요 많은 많습니다 많을', ['多']);
  addGlossary('形容词', '크다 커 커요 큰 컸어요', ['大']);
  addGlossary('形容词', '작다 작아 작아요 작은', ['小']);
  addGlossary('动词', '알다 알아 알아요 압니다 알고 알면 아는 알', ['知道；认识']);
  addGlossary('动词', '알았어요 알았다 알겠어요 알겠습니다', ['知道了；明白了']);
  addGlossary('动词', '모르다 몰라 몰라요 모릅니다 모르는 모르겠어요', ['不知道']);
  addGlossary('动词', '보다 봐 봐요 봅니다 보고 보면 보는 볼 봐서 보세요', ['看，见']);
  addGlossary('助词', '보다', ['比……更（也作动词：看）']);
  addGlossary('动词', '봤어요 봤어 봤다', ['看了（보다 的过去式）']);
  addGlossary('动词', '가다 가요 갑니다 가는 갈 가고 가면 가서 가세요 갑시다', ['去，走']);
  addGlossary('动词', '갔어요 갔어 갔다', ['去了（가다 的过去式）']);
  addGlossary('动词', '오다 와 와요 옵니다 오는 올 오고 오면 와서 오세요', ['来']);
  addGlossary('动词', '왔어요 왔어 왔다', ['来了（오다 的过去式）']);
  addGlossary('动词', '먹다 먹어 먹어요 먹습니다 먹는 먹을 먹고 먹으면 먹어서 먹어봐', ['吃']);
  addGlossary('动词', '먹었어요 먹었어 먹었다', ['吃了（먹다 的过去式）']);
  addGlossary('动词', '마시다 마셔 마셔요 마십니다 마시는 마실 마시고', ['喝']);
  addGlossary('动词', '마셨어요 마셨다', ['喝了（마시다 的过去式）']);
  addGlossary('动词', '주다 줘 줘요 줍니다 주는 줄 주고 주면 주세요', ['给']);
  addGlossary('动词', '줬어요 줬다', ['给了（주다 的过去式）']);
  addGlossary('动词', '받다 받아 받아요 받았어요 받는 받을 받고', ['收到，接受']);
  addGlossary('动词', '말하다 말해 말해요 말했어요 말하는 말할 말하고', ['说，讲话']);
  addGlossary('动词', '이야기하다 이야기해 이야기해요 이야기했어요 이야기하는', ['说话，聊天；故事']);
  addGlossary('动词', '생각하다 생각해 생각해요 생각했어요 생각하는', ['想，思考']);
  addGlossary('动词', '사랑하다 사랑해 사랑해요 사랑했어요 사랑하는', ['爱']);
  addGlossary('动词', '좋아하다 좋아해 좋아해요 좋아했어요 좋아하는', ['喜欢']);

  addGlossary('感叹词', '그래', ['是的；对（半语）']);
  addGlossary('感叹词', '네', ['是；嗯（半语）', '你的']);
  addGlossary('感叹词', '예', ['是（礼貌）']);
  addGlossary('感叹词', '응', ['嗯（半语）']);
  addGlossary('感叹词', '아니요', ['不，不是（礼貌）']);
  addGlossary('感叹词', '아니', ['不，不是（半语）']);
  addGlossary('感叹词', '맞아요 맞아', ['对，没错']);
  addGlossary('感叹词', '감사합니다 고마워요 고마워', ['谢谢']);
  addGlossary('感叹词', '죄송합니다 미안해요 미안', ['对不起']);
  addGlossary('感叹词', '안녕하세요 안녕', ['你好；再见']);
  addGlossary('感叹词', '괜찮아요 괜찮아', ['没关系；还好']);
  addGlossary('感叹词', '잘했어요', ['做得好']);
  addGlossary('感叹词', '힘내세요 화이팅', ['加油']);
  addGlossary('感叹词', '잠깐만 잠시만', ['等一下，请稍等']);
  addGlossary('感叹词', '여보세요', ['喂（电话）']);

  // Copula forms (이다) are common subtitle tokens.
  addGlossary('助动词', '이다 이야 입니다 입니까 이에요 예요', ['是（断定/礼貌）']);
  addGlossary('助动词', '이었어요 이었다 였어요 였다', ['曾是（이다 的过去式）']);

  function lookupGlossary(raw) {
    const word = normalizeWord(raw);
    if (!word) return null;
    const hit = GLOSSARY[word];
    if (!hit) return null;
    return { word, pos: hit.pos, meanings: hit.meanings.slice() };
  }

  global.YTLR_KO = {
    isKoreanText,
    hasHangul,
    countHangul: (text) => (String(text || '').match(HANGUL_GLOBAL_RE) || []).length,
    segmentWords,
    splitWords,
    countWords,
    normalizeWord,
    normalizePhrase,
    deinflect,
    stripParticles,
    isConjugatedForm,
    lookupGlossary
  };
})(typeof globalThis !== 'undefined' ? globalThis : window);
