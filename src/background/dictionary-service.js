import { CONTRACTION_MAP, getWordCandidates } from './lemmatizer.js';
import { MINI_DICT } from './mini-dict.js';
import '../shared/ja-lang.js';
import '../shared/ko-lang.js';

// Set up by src/shared/ja-lang.js and ko-lang.js. Used for de-inflection so an
// inflected subtitle word (食べました / 먹었어요) can be looked up by its
// dictionary form.
const JA_LANG = globalThis.YTLR_JA || null;
const KO_LANG = globalThis.YTLR_KO || null;

const CACHE_STORAGE_KEY = 'ytlr_dict_cache';
const CACHE_VERSION = 3;
const MAX_STORED_ENTRIES = 1000;
const MAX_EXAMPLES = 2;
const FETCH_TIMEOUT_MS = 3500;
const PHRASE_CACHE_PREFIX = 'phrase:';
const JA_WORD_CACHE_PREFIX = 'ja:';
const JA_PHRASE_CACHE_PREFIX = 'ja-phrase:';
const KO_WORD_CACHE_PREFIX = 'ko:';
const KO_PHRASE_CACHE_PREFIX = 'ko-phrase:';
const MAX_PHRASE_CHARS = 300;
const MAX_PHRASE_TERMS_PER_GROUP = 8;
const MAX_JA_DEINFLECT_CANDIDATES = 3;
const MAX_KO_DEINFLECT_CANDIDATES = 6;
const PHRASE_WORD_RE = /[A-Za-z]+(?:['’][A-Za-z]+)*(?:-[A-Za-z]+)*/g;

const POS_TAG_SOURCE =
  '(?:n|v|vt|vi|adj|adv|prep|conj|pron|art|num|int|interj|aux|modal|abbr|contr|det|part|pl|prefix|suffix|link-v|comb)';
const POS_GROUP_SOURCE = `${POS_TAG_SOURCE}(?:\\.?\\s*(?:&|\\/)\\s*${POS_TAG_SOURCE})*\\.`;
const POS_PREFIX_RE = new RegExp(`^(${POS_GROUP_SOURCE})\\s*(.+)$`, 'i');
const POS_SPLIT_RE = new RegExp(`(?<![a-zA-Z&/])(?=${POS_GROUP_SOURCE}\\s)`, 'i');
const CN_POS_PREFIX_RE = /^【([^】]+)】\s*(.+)$/;

const memDictCache = new Map();
const memLineCache = new Map();
let persistedCache = null;

async function fetchJsonWithTimeout(url, timeoutMs = FETCH_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) return null;
    return await res.json();
  } catch (_err) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function getPersistedCache() {
  if (persistedCache) return persistedCache;
  try {
    const data = await chrome.storage.local.get(CACHE_STORAGE_KEY);
    persistedCache = data[CACHE_STORAGE_KEY] && typeof data[CACHE_STORAGE_KEY] === 'object'
      ? data[CACHE_STORAGE_KEY]
      : {};
  } catch (_err) {
    persistedCache = {};
  }
  return persistedCache;
}

async function saveToCache(word, entry) {
  memDictCache.set(word, entry);
  try {
    const store = await getPersistedCache();
    store[word] = {
      ...entry,
      cachedAt: Date.now()
    };
    const keys = Object.keys(store);
    if (keys.length > MAX_STORED_ENTRIES) {
      keys
        .sort((a, b) => (store[a].cachedAt || 0) - (store[b].cachedAt || 0))
        .slice(0, keys.length - MAX_STORED_ENTRIES)
        .forEach((k) => delete store[k]);
    }
    await chrome.storage.local.set({ [CACHE_STORAGE_KEY]: store });
  } catch (_err) {
    // Ignore storage quota errors
  }
}

function formatIpa(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if ((s.startsWith('/') && s.endsWith('/')) || (s.startsWith('[') && s.endsWith(']'))) {
    return s;
  }
  return `/${s}/`;
}

function splitMeaningsOutsideParens(text) {
  const str = String(text || '').trim();
  if (!str) return [];

  const result = [];
  let current = '';
  let depth = 0;

  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    if (ch === '(' || ch === '（' || ch === '[' || ch === '【') {
      depth += 1;
      current += ch;
    } else if (ch === ')' || ch === '）' || ch === ']' || ch === '】') {
      depth = Math.max(0, depth - 1);
      current += ch;
    } else if ((ch === '；' || ch === ';') && depth === 0) {
      const part = current.trim();
      if (part) result.push(part);
      current = '';
    } else {
      current += ch;
    }
  }

  const tail = current.trim();
  if (tail) result.push(tail);
  return result;
}

function parseMeaningLine(rawLine, fallbackPos = '') {
  const trimmed = String(rawLine || '').trim().replace(/[；;]+$/, '');
  if (!trimmed) return null;

  const posMatch = trimmed.match(POS_PREFIX_RE);
  if (posMatch) {
    return {
      pos: posMatch[1].replace(/\s+/g, '').toLowerCase(),
      meanings: splitMeaningsOutsideParens(posMatch[2])
    };
  }

  const cnMatch = trimmed.match(CN_POS_PREFIX_RE);
  if (cnMatch) {
    return {
      pos: cnMatch[1].trim(),
      meanings: splitMeaningsOutsideParens(cnMatch[2])
    };
  }

  return {
    pos: fallbackPos,
    meanings: splitMeaningsOutsideParens(trimmed)
  };
}

function mergeMeaningGroups(rawGroups) {
  const merged = [];
  const byPos = new Map();

  for (const group of rawGroups) {
    if (!group || !Array.isArray(group.meanings) || group.meanings.length === 0) continue;
    const pos = String(group.pos || '').trim();
    const key = pos.toLowerCase();

    if (!byPos.has(key)) {
      const entry = { pos, meanings: [] };
      byPos.set(key, entry);
      merged.push(entry);
    }

    const target = byPos.get(key);
    for (const m of group.meanings) {
      if (m && !target.meanings.includes(m)) {
        target.meanings.push(m);
      }
    }
  }

  return merged;
}

function parseYoudaoExplain(explainStr) {
  if (!explainStr || typeof explainStr !== 'string') return [];
  const segments = explainStr.split(POS_SPLIT_RE);
  const items = [];
  for (const seg of segments) {
    const parsed = parseMeaningLine(seg);
    if (parsed && parsed.meanings.length > 0) {
      items.push(parsed);
    }
  }
  return mergeMeaningGroups(items);
}

function stripHtmlTags(raw) {
  return String(raw || '')
    .replace(/<[^>]+>/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function sanitizeHighlightHtml(raw) {
  const str = String(raw || '').trim();
  if (!str) return '';

  // Preserve balanced <b>...</b> markers for safe DOM highlighting and strip any other markup
  const parts = str.split(/(<\/?b\b[^>]*>)/gi);
  let depth = 0;
  let out = '';

  for (const part of parts) {
    if (/^<b\b[^>]*>$/i.test(part)) {
      if (depth === 0) out += '<b>';
      depth += 1;
    } else if (/^<\/b\b[^>]*>$/i.test(part)) {
      if (depth > 0) {
        depth -= 1;
        if (depth === 0) out += '</b>';
      }
    } else {
      out += part.replace(/<[^>]+>/g, '');
    }
  }

  if (depth > 0) out += '</b>';
  return out.replace(/\s+/g, ' ').trim();
}

function appendUniqueExamples(target, seenEn, seenCn, candidates, maxCount = MAX_EXAMPLES) {
  for (const cand of candidates) {
    if (target.length >= maxCount) break;
    const en = String(cand?.en || '').trim();
    if (!en) continue;

    const enKey = en.toLowerCase().replace(/[^a-z0-9]/g, '');
    if (!enKey || seenEn.has(enKey)) continue;

    const cn = String(cand?.cn || '').trim();
    const cnKey = cn.replace(/[\s，。！？；：、“”‘’（）().,!?;:'"-]/g, '');
    if (cnKey.length >= 10 && seenCn.has(cnKey)) continue;

    seenEn.add(enKey);
    if (cnKey) seenCn.add(cnKey);

    target.push({
      en,
      enRich: cand.enRich || en,
      cn,
      source: String(cand.source || '').trim()
    });
  }
}

function extractYoudaoExamples(json) {
  const examples = [];
  const seenEn = new Set();
  const seenCn = new Set();

  const blngPairs = Array.isArray(json?.blng_sents_part?.['sentence-pair'])
    ? json.blng_sents_part['sentence-pair']
    : [];

  const blngCandidates = blngPairs.map((pair) => {
    const en = stripHtmlTags(pair?.sentence || pair?.['sentence-eng'] || '');
    const enRich = sanitizeHighlightHtml(pair?.['sentence-eng'] || pair?.sentence || en);
    return {
      en,
      enRich,
      cn: String(pair?.['sentence-translation'] || '').trim(),
      source: String(pair?.source || '').trim()
    };
  });
  appendUniqueExamples(examples, seenEn, seenCn, blngCandidates);

  if (examples.length < MAX_EXAMPLES) {
    const transList = Array.isArray(json?.expand_ec?.word?.[0]?.transList)
      ? json.expand_ec.word[0].transList
      : [];
    const expandCandidates = [];
    for (const item of transList) {
      const sents = Array.isArray(item?.content?.sents) ? item.content.sents : [];
      for (const s of sents) {
        const en = stripHtmlTags(s?.sentSpeech || s?.sentOrig || '');
        const enRich = sanitizeHighlightHtml(s?.sentOrig || s?.sentSpeech || en);
        expandCandidates.push({
          en,
          enRich,
          cn: String(s?.sentTrans || '').trim(),
          source: String(s?.source || '').trim()
        });
      }
    }
    appendUniqueExamples(examples, seenEn, seenCn, expandCandidates);
  }

  return examples;
}

function parseYoudaoWebMeanings(json, word) {
  const list = Array.isArray(json?.web_trans?.['web-translation'])
    ? json.web_trans['web-translation']
    : [];
  if (list.length === 0) return [];

  const lower = word.toLowerCase();
  const exact = list.filter((item) => item?.key?.toLowerCase() === lower);
  const targets = exact.length > 0 ? exact : list.slice(0, 1);

  const meanings = [];
  for (const item of targets) {
    const trans = Array.isArray(item?.trans) ? item.trans : [];
    for (const t of trans) {
      const val = String(t?.value || '').trim();
      if (val && !meanings.includes(val)) {
        meanings.push(val);
      }
    }
  }

  return meanings.length > 0 ? [{ pos: '网络', meanings }] : [];
}

async function fetchYoudaoDetail(word) {
  const dicts = encodeURIComponent(
    JSON.stringify({
      count: 99,
      dicts: [['ec', 'expand_ec', 'blng_sents_part', 'simple', 'web_trans']]
    })
  );
  const url = `https://dict.youdao.com/jsonapi?q=${encodeURIComponent(word)}&jsonversion=2&client=mobile&dicts=${dicts}`;
  const json = await fetchJsonWithTimeout(url);
  if (!json || typeof json !== 'object') return null;

  const ecWord = Array.isArray(json?.ec?.word) ? json.ec.word[0] : null;
  const simpleWord = Array.isArray(json?.simple?.word) ? json.simple.word[0] : null;

  const rawGroups = [];
  const trs = Array.isArray(ecWord?.trs) ? ecWord.trs : [];
  for (const trGroup of trs) {
    const fallbackPos = typeof trGroup?.pos === 'string' ? trGroup.pos.trim() : '';
    const trList = Array.isArray(trGroup?.tr) ? trGroup.tr : [];
    for (const trItem of trList) {
      const lines = Array.isArray(trItem?.l?.i)
        ? trItem.l.i
        : typeof trItem?.l?.i === 'string'
          ? [trItem.l.i]
          : [];
      for (const line of lines) {
        const parsed = parseMeaningLine(line, fallbackPos);
        if (parsed && parsed.meanings.length > 0) {
          rawGroups.push(parsed);
        }
      }
    }
  }

  const chineseMeanings = mergeMeaningGroups(rawGroups);
  const webMeanings = parseYoudaoWebMeanings(json, word);
  const examples = extractYoudaoExamples(json);
  const phoneticUs = formatIpa(ecWord?.usphone || simpleWord?.usphone);
  const phoneticUk = formatIpa(ecWord?.ukphone || simpleWord?.ukphone);

  if (
    chineseMeanings.length === 0 &&
    webMeanings.length === 0 &&
    examples.length === 0 &&
    !phoneticUs &&
    !phoneticUk
  ) {
    return null;
  }

  const matchedWord =
    (typeof ecWord?.['return-phrase']?.l?.i === 'string' && ecWord['return-phrase'].l.i) ||
    (typeof simpleWord?.['return-phrase'] === 'string' && simpleWord['return-phrase']) ||
    word;

  return {
    matchedWord,
    phoneticUs,
    phoneticUk,
    chineseMeanings,
    webMeanings,
    examples
  };
}

function pickPhoneticAndAudio(entry) {
  let phoneticUs = '';
  let phoneticUk = '';
  let audioUs = '';
  let audioUk = '';
  let fallbackPhonetic = entry?.phonetic || '';
  let fallbackAudio = '';

  const phonetics = Array.isArray(entry?.phonetics) ? entry.phonetics : [];
  for (const p of phonetics) {
    const text = formatIpa(p?.text || '');
    let audio = (p?.audio || '').trim();
    if (audio && audio.startsWith('//')) {
      audio = 'https:' + audio;
    }

    if (text && !fallbackPhonetic) fallbackPhonetic = text;
    if (audio && !fallbackAudio) fallbackAudio = audio;

    const lowerAudio = audio.toLowerCase();
    if (lowerAudio.includes('-us') || lowerAudio.includes('_us')) {
      if (text && !phoneticUs) phoneticUs = text;
      if (audio && !audioUs) audioUs = audio;
    } else if (lowerAudio.includes('-uk') || lowerAudio.includes('-gb') || lowerAudio.includes('_uk')) {
      if (text && !phoneticUk) phoneticUk = text;
      if (audio && !audioUk) audioUk = audio;
    }
  }

  fallbackPhonetic = formatIpa(fallbackPhonetic);
  return {
    phoneticUs: phoneticUs || fallbackPhonetic,
    phoneticUk: phoneticUk || fallbackPhonetic,
    audioUs: audioUs || fallbackAudio,
    audioUk: audioUk || fallbackAudio
  };
}

async function fetchDictionaryApi(word, timeoutMs = FETCH_TIMEOUT_MS) {
  const url = `https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(word)}`;
  const json = await fetchJsonWithTimeout(url, timeoutMs);
  if (!Array.isArray(json) || json.length === 0) return null;

  const first = json[0];
  const pa = pickPhoneticAndAudio(first);
  const examples = [];
  const seenEn = new Set();

  if (Array.isArray(first?.meanings)) {
    for (const m of first.meanings) {
      const defs = Array.isArray(m?.definitions) ? m.definitions : [];
      for (const d of defs) {
        if (d?.example) {
          const en = stripHtmlTags(d.example);
          const enKey = en.toLowerCase().replace(/[^a-z0-9]/g, '');
          if (en && enKey && !seenEn.has(enKey)) {
            seenEn.add(enKey);
            examples.push({ en, enRich: en, cn: '', source: '' });
          }
        }
        if (examples.length >= MAX_EXAMPLES) break;
      }
      if (examples.length >= MAX_EXAMPLES) break;
    }
  }

  return {
    matchedWord: first?.word || word,
    ...pa,
    examples
  };
}

async function fetchGoogleDict(text, isSingleWord = true, lang = 'en') {
  const sl = lang === 'ja' ? 'ja' : lang === 'ko' ? 'ko' : 'en';
  if (!isSingleWord) {
    const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${sl}&tl=zh-CN&dt=t&q=${encodeURIComponent(text)}`;
    const json = await fetchJsonWithTimeout(url);
    if (!Array.isArray(json)) return null;

    let translation = '';
    if (Array.isArray(json[0])) {
      translation = json[0]
        .map((part) => (Array.isArray(part) && typeof part[0] === 'string' ? part[0] : ''))
        .join('')
        .trim();
    }
    return translation ? { translation, chineseMeanings: [], examples: [] } : null;
  }

  const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${sl}&tl=zh-CN&dj=1&dt=t&dt=bd&dt=ex&q=${encodeURIComponent(text)}`;
  const json = await fetchJsonWithTimeout(url);
  if (!json || typeof json !== 'object') return null;

  const translation = Array.isArray(json.sentences)
    ? json.sentences
        .map((part) => (typeof part?.trans === 'string' ? part.trans : ''))
        .join('')
        .trim()
    : '';

  const chineseMeanings = [];
  if (Array.isArray(json.dict)) {
    for (const group of json.dict) {
      const posRaw = typeof group?.pos === 'string' ? group.pos : '';
      const terms = Array.isArray(group?.terms)
        ? group.terms.filter((t) => typeof t === 'string' && t.trim()).map((t) => t.trim())
        : [];
      if (terms.length > 0) {
        chineseMeanings.push({
          pos: normalizePosAbbrev(posRaw),
          meanings: terms
        });
      }
    }
  }

  const examples = [];
  const seenEn = new Set();
  const seenCn = new Set();
  const rawExamples = Array.isArray(json.examples?.example) ? json.examples.example : [];
  appendUniqueExamples(
    examples,
    seenEn,
    seenCn,
    rawExamples.map((ex) => {
      const en = stripHtmlTags(ex?.text || '');
      const enRich = sanitizeHighlightHtml(ex?.text || en);
      return { en, enRich, cn: '', source: '' };
    })
  );

  if (!translation && chineseMeanings.length === 0 && examples.length === 0) return null;
  return {
    translation,
    chineseMeanings: mergeMeaningGroups(chineseMeanings),
    examples
  };
}

async function fetchMyMemory(text, lang = 'en') {
  const langpair = lang === 'ja' ? 'ja|zh-CN' : lang === 'ko' ? 'ko|zh-CN' : 'en|zh-CN';
  const url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(text)}&langpair=${langpair}`;
  const json = await fetchJsonWithTimeout(url);
  const translated = json?.responseData?.translatedText;
  if (!translated || typeof translated !== 'string') return '';
  // MyMemory reports quota exhaustion inside the payload with a 200 status.
  if (/MYMEMORY WARNING/i.test(translated)) return '';
  if (translated.toLowerCase() === text.toLowerCase()) return '';
  return translated.trim();
}

function normalizePosAbbrev(pos) {
  const p = (pos || '').toLowerCase();
  const map = {
    noun: 'n.',
    verb: 'v.',
    adjective: 'adj.',
    adverb: 'adv.',
    preposition: 'prep.',
    conjunction: 'conj.',
    pronoun: 'pron.',
    interjection: 'int.',
    article: 'art.',
    abbreviation: 'abbr.',
    auxiliary: 'aux.'
  };
  return map[p] || (p ? p + '.' : '');
}

function lookupMiniDict(candidates) {
  for (const cand of candidates) {
    const row = MINI_DICT[cand];
    if (row) {
      return {
        matchedWord: cand,
        phoneticUs: formatIpa(row[0] || ''),
        phoneticUk: formatIpa(row[1] || ''),
        chineseMeanings: parseYoudaoExplain(row[2] || ''),
        chineseSummary: row[2] || ''
      };
    }
  }
  return null;
}

function formatChineseSummary(meanings, fallbackText) {
  if (Array.isArray(meanings) && meanings.length > 0) {
    return meanings
      .map((m) => `${m.pos ? m.pos + ' ' : ''}${m.meanings.join('；')}`)
      .join(' | ');
  }
  return fallbackText || '';
}

export function buildYoudaoVoiceUrl(word, accent = 'us') {
  const type = accent === 'uk' ? 1 : 2;
  return `https://dict.youdao.com/dictvoice?audio=${encodeURIComponent(word)}&type=${type}`;
}

// Youdao's Japanese voice endpoint takes the kana reading (or any Japanese text)
// with le=jap instead of the English type= parameter.
export function buildYoudaoJaVoiceUrl(text) {
  const clean = String(text || '').trim();
  if (!clean) return '';
  return `https://dict.youdao.com/dictvoice?audio=${encodeURIComponent(clean)}&le=jap`;
}

// Youdao's Korean voice endpoint uses le=ko.
export function buildYoudaoKoVoiceUrl(text) {
  const clean = String(text || '').trim();
  if (!clean) return '';
  return `https://dict.youdao.com/dictvoice?audio=${encodeURIComponent(clean)}&le=ko`;
}

// ==================== Japanese lookups (日 → 中) ====================
const JA_PITCH_RE = /[\u2460-\u24EA]/g;
const JA_KANA_RE = /[\u3040-\u30FF]/;

function normalizeJaText(raw) {
  if (JA_LANG) return JA_LANG.normalizePhrase(raw);
  return String(raw || '')
    .normalize('NFKC')
    .replace(/\s+/g, ' ')
    .trim();
}

function cleanJaReading(raw) {
  const s = String(raw || '')
    .replace(/[·・]/g, '')
    .replace(JA_PITCH_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!s) return '';
  const first = s.split(' ')[0] || '';
  // A "reading" written with kanji is just the headword again.
  return JA_KANA_RE.test(first) ? first : '';
}

function jaRomaji(reading) {
  if (!reading) return '';
  return JA_LANG && typeof JA_LANG.toRomaji === 'function' ? JA_LANG.toRomaji(reading) : '';
}

// Particles are written in kana but pronounced differently from their spelling.
function jaGlossaryReading(word) {
  if (word === 'は') return 'わ';
  if (word === 'へ') return 'え';
  if (word === 'を') return 'お';
  return word;
}

// jc tr entries wrap their text in {l:{i:[...]}} and sometimes nest exam
// objects. Collect the strings and skip everything that is example markup.
function collectJcStrings(node, out = []) {
  if (node == null) return out;
  if (typeof node === 'string') {
    // Some jc meanings embed markup such as [学生時代(じだい)<sup>⑤</sup>].
    const text = stripHtmlTags(node);
    if (text) out.push(text);
    return out;
  }
  if (Array.isArray(node)) {
    for (const item of node) collectJcStrings(item, out);
    return out;
  }
  if (typeof node === 'object') {
    if (typeof node['#text'] === 'string') {
      const text = stripHtmlTags(node['#text']);
      if (text) out.push(text);
      return out;
    }
    if (node.l) return collectJcStrings(node.l, out);
    if (node.i) return collectJcStrings(node.i, out);
  }
  return out;
}

function readJcValue(node) {
  if (!node) return '';
  if (typeof node === 'string') return node.trim();
  if (typeof node.i === 'string') return node.i.trim();
  if (Array.isArray(node.i)) {
    const joined = node.i.filter((part) => typeof part === 'string').join('');
    if (joined) return joined.trim();
  }
  if (node.l) return readJcValue(node.l);
  return '';
}

async function fetchYoudaoJa(word) {
  if (!word) return null;
  const dicts = encodeURIComponent(
    JSON.stringify({ count: 12, dicts: [['jc', 'blng_sents_part', 'simple']] })
  );
  const url = `https://dict.youdao.com/jsonapi?q=${encodeURIComponent(word)}&le=jap&jsonversion=2&client=mobile&dicts=${dicts}`;
  const json = await fetchJsonWithTimeout(url);
  if (!json || typeof json !== 'object') return null;

  const allWords = Array.isArray(json?.jc?.word) ? json.jc.word.filter(Boolean) : [];
  // かく has entries for 書く / 描く / 欠く / 掻く; only take the ones whose
  // headword is actually the requested word (exact first, then "書く·描く").
  const exactWords = allWords.filter((item) => String(item?.origin || '').trim() === word);
  const relatedWords = allWords.filter(
    (item) => String(item?.origin || '').includes(word) && !exactWords.includes(item)
  );
  const jcWords = exactWords.length > 0 || relatedWords.length > 0
    ? exactWords.concat(relatedWords)
    : allWords.slice(0, 1);
  const jcWord = jcWords[0] || null;
  const simpleWord = Array.isArray(json?.simple?.word) ? json.simple.word[0] : null;

  const groups = [];
  for (const entryWord of jcWords) {
    const trs = Array.isArray(entryWord?.trs) ? entryWord.trs : [];
    for (const trGroup of trs) {
      const pos = typeof trGroup?.pos === 'string' ? trGroup.pos.trim() : '';
      const meanings = [];
      const trList = Array.isArray(trGroup?.tr) ? trGroup.tr : [];
      for (const trItem of trList) {
        for (const text of collectJcStrings(trItem?.l)) {
          if (!meanings.includes(text)) meanings.push(text);
        }
      }
      if (meanings.length > 0) groups.push({ pos, meanings });
    }
  }

  let reading = cleanJaReading(readJcValue(jcWord?.['return-phrase']));
  if (!reading) reading = cleanJaReading(readJcValue(simpleWord?.['return-phrase']));
  if (!reading) {
    const speech = jcWord?.speech || simpleWord?.speech || '';
    if (speech) {
      try {
        reading = cleanJaReading(decodeURIComponent(String(speech).split('&')[0]));
      } catch (_err) {}
    }
  }
  if (!reading && JA_KANA_RE.test(word) && !/[\u4E00-\u9FFF]/.test(word)) reading = word;

  return {
    word,
    matchedWord: readJcValue(jcWord?.['return-phrase']) || word,
    reading,
    chineseMeanings: mergeMeaningGroups(groups),
    examples: extractYoudaoExamples(json),
    // For kana-only queries such as する the jc list is only homophone kanji
    // verbs (掏る / 刷る / 擦る); the suggest index has the real entry.
    originMatched:
      exactWords.length > 0 ||
      relatedWords.length > 0 ||
      !(JA_LANG ? JA_LANG.isKanaOnly(word) : false)
  };
}

// The suggest endpoint covers headwords the jc dictionary is missing (行く, 寝る,
// 座る, 帰る…) and also supplies a kana reading plus a learner-friendly POS.
async function fetchYoudaoSuggest(word) {
  if (!word) return null;
  const url = `https://dict.youdao.com/suggest?num=5&ver=3.0&doctype=json&cache=false&le=jap&q=${encodeURIComponent(word)}`;
  const json = await fetchJsonWithTimeout(url);
  const entries = Array.isArray(json?.data?.entries) ? json.data.entries : [];
  const exact = entries.find((entry) => String(entry?.entry || '').trim() === word);
  if (!exact) return null;

  const show = String(exact.show || '');
  const pipe = show.indexOf('|');
  const reading = pipe >= 0 ? cleanJaReading(show.slice(pipe + 1)) : '';

  const explain = String(exact.explain || '').trim();
  if (!explain) return null;

  const posMatch = explain.match(/^【([^】]+)】\s*([\s\S]*)$/);
  const pos = posMatch ? posMatch[1].trim() : '';
  const body = posMatch ? posMatch[2] : explain;
  const meanings = body
    .split(/[。；;]+/)
    .map((part) => part.trim())
    .filter(Boolean)
    .slice(0, 8);

  if (meanings.length === 0) return null;
  return {
    word,
    reading,
    chineseMeanings: [{ pos, meanings }],
    examples: []
  };
}

export async function lookupJapaneseWord(rawWord, accent = 'us') {
  const word = normalizeJaText(rawWord);
  if (!word || word.length > MAX_PHRASE_CHARS) return null;

  const cacheKey = `${JA_WORD_CACHE_PREFIX}${word}`;
  const cached = await readPhraseCache(cacheKey, accent);
  if (cached) return cached;

  // Particles and polite/auxiliary forms: a real dictionary only has homographs
  // for them (は -> 刃, と -> 戸), so answer from the built-in grammar glossary.
  const glossary = JA_LANG?.lookupGlossary?.(word) || null;
  if (glossary) {
    const meaningGroups = [{ pos: glossary.pos, meanings: glossary.meanings }];
    const reading = JA_KANA_RE.test(word) ? jaGlossaryReading(word) : '';
    const entry = {
      v: CACHE_VERSION,
      lang: 'ja',
      word,
      isPhrase: false,
      wordCount: 1,
      lemma: '',
      contractionNote: '',
      reading,
      romaji: jaRomaji(reading),
      phoneticUs: reading,
      phoneticUk: reading,
      audioUs: buildYoudaoJaVoiceUrl(word),
      audioUk: buildYoudaoJaVoiceUrl(word),
      chineseMeanings: meaningGroups,
      chineseSummary: formatChineseSummary(meaningGroups, ''),
      examples: [],
      source: 'ja-grammar'
    };
    await saveToCache(cacheKey, entry);
    return attachPreferredAccent(entry, accent, 'ja-grammar');
  }

  const primary = await fetchYoudaoJa(word);
  let chineseMeanings = primary?.chineseMeanings || [];
  if (chineseMeanings.length > 0 && primary && primary.originMatched === false) {
    // Kana-only query that only matched homograph kanji entries: not trustworthy.
    chineseMeanings = [];
  }
  let reading = primary?.reading || '';
  let examples = primary?.examples || [];
  let lemma = '';

  // Inflected subtitle words: ask for the dictionary form candidates in
  // parallel, then keep the first one Youdao actually knows. The suggest
  // endpoint is a second chance because the jc dictionary has gaps (行く, 寝る…).
  if (chineseMeanings.length === 0) {
    const candidates = (JA_LANG ? JA_LANG.deinflect(word) : [])
      .filter((candidate) => candidate && candidate !== word)
      .slice(0, MAX_JA_DEINFLECT_CANDIDATES);

    const [suggestRes, ...candidateResults] = await Promise.all([
      fetchYoudaoSuggest(word),
      ...candidates.map((candidate) => fetchYoudaoJa(candidate))
    ]);

    // A dictionary entry for the base form teaches more than Youdao's machine
    // generated "…的ます形进行式" notes, so the base form wins. Single kana
    // candidates are rule leftovers (し -> す), never the real base form.
    const hits = candidateResults
      .map((res, index) => ({ res, index }))
      .filter(
        (hit) =>
          hit.res?.chineseMeanings?.length &&
          hit.res.originMatched !== false &&
          candidates[hit.index].length > 1
      )
      .sort((a, b) => candidates[a.index].length - candidates[b.index].length);

    if (hits.length > 0) {
      const { res: hit, index } = hits[0];
      lemma = candidates[index];
      chineseMeanings = hit.chineseMeanings;
      reading = hit.reading || reading;
      if (examples.length === 0) examples = hit.examples || [];
    }

    // 寝ています / 座っています: the jc dictionary has no entry, so try the base
    // form through the suggest index before falling back to the surface form.
    if (chineseMeanings.length === 0 && candidates.length > 0) {
      const pool = candidates.filter((candidate) => candidate.length > 1).slice(0, 3);
      const suggestResults = await Promise.all(pool.map((candidate) => fetchYoudaoSuggest(candidate)));
      const hitIndex = suggestResults.findIndex((res) => res?.chineseMeanings?.length);
      if (hitIndex >= 0) {
        lemma = pool[hitIndex];
        chineseMeanings = suggestResults[hitIndex].chineseMeanings;
        reading = suggestResults[hitIndex].reading || reading;
      }
    }

    if (chineseMeanings.length === 0 && suggestRes?.chineseMeanings?.length) {
      chineseMeanings = suggestRes.chineseMeanings;
      reading = reading || suggestRes.reading;
    }
  }

  if (chineseMeanings.length === 0) {
    const google = await fetchGoogleDict(word, true, 'ja');
    const translation = google?.translation || (await fetchMyMemory(word, 'ja'));
    if (translation && translation.toLowerCase() !== word.toLowerCase()) {
      chineseMeanings = [{ pos: '释义', meanings: [translation] }];
    }
  }

  if (chineseMeanings.length === 0) return null;

  if (!reading && JA_LANG && JA_LANG.isKanaOnly(word)) reading = word;
  const romaji = jaRomaji(reading);
  const audioUrl = buildYoudaoJaVoiceUrl(reading || word);
  const entry = {
    v: CACHE_VERSION,
    lang: 'ja',
    word,
    isPhrase: false,
    wordCount: 1,
    lemma: lemma && lemma !== word ? lemma : '',
    contractionNote: '',
    reading,
    romaji,
    phoneticUs: reading,
    phoneticUk: reading,
    audioUs: audioUrl,
    audioUk: audioUrl,
    chineseMeanings,
    chineseSummary: formatChineseSummary(chineseMeanings, ''),
    examples: Array.isArray(examples) ? examples.slice(0, MAX_EXAMPLES) : [],
    source: 'ja'
  };

  await saveToCache(cacheKey, entry);
  return attachPreferredAccent(entry, accent, 'ja');
}

export async function lookupJapanesePhrase(rawText, accent = 'us') {
  const text = normalizeJaText(rawText);
  if (!text || text.length > MAX_PHRASE_CHARS) return null;

  const wordCount = JA_LANG ? JA_LANG.countWords(text) : 1;
  if (wordCount < 2) return lookupJapaneseWord(text, accent);

  const cacheKey = `${JA_PHRASE_CACHE_PREFIX}${text}`;
  const cached = await readPhraseCache(cacheKey, accent);
  if (cached) return cached;

  const [primary, google] = await Promise.all([
    fetchYoudaoJa(text),
    fetchGoogleDict(text, true, 'ja')
  ]);

  let translation = google?.translation || '';
  if (!translation) translation = await fetchMyMemory(text, 'ja');
  if (translation && translation.toLowerCase() === text.toLowerCase()) translation = '';

  const groups = [];
  if (translation) groups.push({ pos: '释义', meanings: [translation] });
  if (primary?.chineseMeanings?.length) {
    for (const group of primary.chineseMeanings) {
      groups.push({ pos: group.pos || '短语', meanings: group.meanings });
    }
  }

  const chineseMeanings = mergeMeaningGroups(groups);
  if (chineseMeanings.length === 0) return null;

  let reading = primary?.reading || '';
  if (!reading && JA_LANG && !JA_LANG.hasKanji(text) && JA_KANA_RE.test(text)) {
    reading = text;
  }
  const audioUrl = buildYoudaoJaVoiceUrl(text);
  const entry = {
    v: CACHE_VERSION,
    lang: 'ja',
    word: text,
    isPhrase: true,
    wordCount,
    lemma: '',
    contractionNote: '',
    reading,
    romaji: jaRomaji(reading),
    phoneticUs: reading,
    phoneticUk: reading,
    audioUs: audioUrl,
    audioUk: audioUrl,
    chineseMeanings,
    chineseSummary: formatChineseSummary(chineseMeanings, translation),
    examples: primary?.examples ? primary.examples.slice(0, MAX_EXAMPLES) : [],
    source: 'ja-phrase'
  };

  await saveToCache(cacheKey, entry);
  return attachPreferredAccent(entry, accent, 'ja-phrase');
}

// ==================== Korean lookups (한 → 中) ====================
const MAX_KO_MEANINGS_PER_GROUP = 8;

function normalizeKoText(raw) {
  if (KO_LANG) return KO_LANG.normalizePhrase(raw);
  return String(raw || '')
    .normalize('NFKC')
    .replace(/\s+/g, ' ')
    .trim();
}

function collectKoStrings(node, out = []) {
  if (node == null) return out;
  if (typeof node === 'string') {
    const text = stripHtmlTags(node).replace(/\s+/g, ' ').trim();
    if (text) out.push(text);
    return out;
  }
  if (Array.isArray(node)) {
    for (const item of node) collectKoStrings(item, out);
    return out;
  }
  if (typeof node === 'object') {
    if (node.i != null) collectKoStrings(node.i, out);
    else if (node.l != null) collectKoStrings(node.l, out);
  }
  return out;
}

// Youdao's Korean dictionary wraps meanings with section numbers and sometimes
// repeats the Korean part-of-speech name as a meaning; keep real Chinese text.
function cleanKoMeaning(raw) {
  let text = stripHtmlTags(raw).replace(/\s+/g, ' ').trim();
  if (!text) return '';
  if (/^[\dⅠⅡⅢⅣⅤⅥ\s.\-–]+$/.test(text)) return '';
  if (/^[\uAC00-\uD7AF\s]+$/.test(text)) return '';
  if (!/[\u4E00-\u9FFF]/.test(text)) return '';
  text = text.replace(/^\d+\s*[.、)]\s*/, '').trim();
  return text;
}

async function fetchYoudaoKo(word) {
  if (!word) return null;
  const dicts = encodeURIComponent(
    JSON.stringify({ count: 12, dicts: [['kc', 'blng_sents_part', 'simple']] })
  );
  const url = `https://dict.youdao.com/jsonapi?q=${encodeURIComponent(word)}&le=ko&jsonversion=2&client=mobile&dicts=${dicts}`;
  const json = await fetchJsonWithTimeout(url);
  if (!json || typeof json !== 'object') return null;

  const allWords = Array.isArray(json?.kc?.word) ? json.kc.word.filter(Boolean) : [];
  const headword = (item) => readJcValue(item?.['return-phrase']) || '';
  const exactWords = allWords.filter((item) => headword(item).trim() === word);
  // Youdao itself resolves some particles (학교에 -> 학교), so the first entry
  // is still useful when no headword matches the query exactly.
  const chosen = exactWords.length > 0 ? exactWords : allWords.slice(0, 1);

  const groups = [];
  for (const entry of chosen) {
    const trs = Array.isArray(entry?.trs) ? entry.trs : [];
    for (const trGroup of trs) {
      const pos = typeof trGroup?.pos === 'string' ? trGroup.pos.trim() : '';
      const meanings = [];
      const trList = Array.isArray(trGroup?.tr) ? trGroup.tr : [];
      for (const trItem of trList) {
        for (const raw of collectKoStrings(trItem?.l)) {
          const text = cleanKoMeaning(raw);
          if (text && !meanings.includes(text)) meanings.push(text);
        }
      }
      if (meanings.length > 0) {
        groups.push({ pos, meanings: meanings.slice(0, MAX_KO_MEANINGS_PER_GROUP) });
      }
    }
  }

  const chineseMeanings = mergeMeaningGroups(groups);
  const examples = extractYoudaoExamples(json);
  if (chineseMeanings.length === 0 && examples.length === 0) return null;

  return {
    word,
    matchedWord: headword(chosen[0]) || word,
    chineseMeanings,
    examples,
    originMatched: exactWords.length > 0
  };
}

// The suggest index covers headwords missing from the kc dictionary with a
// short Chinese explanation.
async function fetchYoudaoSuggestKo(word) {
  if (!word) return null;
  const url = `https://dict.youdao.com/suggest?num=5&ver=3.0&doctype=json&cache=false&le=ko&q=${encodeURIComponent(word)}`;
  const json = await fetchJsonWithTimeout(url);
  const entries = Array.isArray(json?.data?.entries) ? json.data.entries : [];
  const exact = entries.find((entry) => String(entry?.entry || '').trim() === word);
  if (!exact) return null;

  const explain = String(exact.explain || '').trim();
  if (!explain) return null;
  const meanings = explain
    .split(/[;；]+/)
    .map((part) => part.replace(/^\d+\s*[.、)]\s*/, '').replace(/[。]+$/, '').trim())
    .filter(Boolean)
    .slice(0, MAX_KO_MEANINGS_PER_GROUP);
  if (meanings.length === 0) return null;

  return {
    word,
    chineseMeanings: [{ pos: '', meanings }],
    examples: []
  };
}

function koLookupCandidates(word) {
  const out = [];
  const push = (value) => {
    if (!value || value === word || out.includes(value)) return;
    out.push(value);
  };
  if (KO_LANG) {
    for (const candidate of KO_LANG.deinflect(word)) push(candidate);
    for (const stem of KO_LANG.stripParticles(word)) push(stem);
  }
  return out.slice(0, MAX_KO_DEINFLECT_CANDIDATES);
}

export async function lookupKoreanWord(rawWord, accent = 'us') {
  const word = normalizeKoText(rawWord);
  if (!word || word.length > MAX_PHRASE_CHARS) return null;

  const cacheKey = `${KO_WORD_CACHE_PREFIX}${word}`;
  const cached = await readPhraseCache(cacheKey, accent);
  if (cached) return cached;

  // Particles and common function words: a dictionary only has homographs for
  // many of them, so answer from the built-in grammar glossary.
  const glossary = KO_LANG?.lookupGlossary?.(word) || null;
  if (glossary) {
    const meaningGroups = [{ pos: glossary.pos, meanings: glossary.meanings }];
    const entry = {
      v: CACHE_VERSION,
      lang: 'ko',
      word,
      isPhrase: false,
      wordCount: 1,
      lemma: '',
      contractionNote: '',
      reading: '',
      phoneticUs: '',
      phoneticUk: '',
      audioUs: buildYoudaoKoVoiceUrl(word),
      audioUk: buildYoudaoKoVoiceUrl(word),
      chineseMeanings: meaningGroups,
      chineseSummary: formatChineseSummary(meaningGroups, ''),
      examples: [],
      source: 'ko-grammar'
    };
    await saveToCache(cacheKey, entry);
    return attachPreferredAccent(entry, accent, 'ko-grammar');
  }

  const primary = await fetchYoudaoKo(word);
  let chineseMeanings = primary?.chineseMeanings || [];
  let examples = primary?.examples || [];
  let lemma = primary?.matchedWord && primary.matchedWord !== word ? primary.matchedWord : '';

  // The dictionary sometimes lemmatizes a conjugated verb to the wrong short
  // word (살아요 -> 살). For conjugated tokens without an exact dictionary
  // match, compare the real de-inflected forms before keeping that answer.
  if (
    chineseMeanings.length > 0 &&
    primary &&
    !primary.originMatched &&
    KO_LANG?.isConjugatedForm?.(word)
  ) {
    const forms = KO_LANG.deinflect(word).slice(0, MAX_KO_DEINFLECT_CANDIDATES);
    if (forms.length > 0) {
      const results = await Promise.all(forms.map((form) => fetchYoudaoKo(form)));
      const hit = results
        .map((res, index) => ({ res, index }))
        .find((item) => item.res?.chineseMeanings?.length > 0);
      if (hit) {
        chineseMeanings = hit.res.chineseMeanings;
        lemma = forms[hit.index];
        if (examples.length === 0) examples = hit.res.examples || [];
      }
    }
  }

  // Inflected verbs (먹었어요) and nouns with unusual particles: ask for the
  // dictionary-form and stem candidates in parallel, then keep the first entry
  // Youdao actually knows.
  if (chineseMeanings.length === 0) {
    const candidates = koLookupCandidates(word);
    const [suggestRes, ...candidateResults] = await Promise.all([
      fetchYoudaoSuggestKo(word),
      ...candidates.map((candidate) => fetchYoudaoKo(candidate))
    ]);

    const hit = candidateResults
      .map((res, index) => ({ res, index }))
      .find((item) => item.res?.chineseMeanings?.length > 0);
    if (hit) {
      lemma = candidates[hit.index];
      chineseMeanings = hit.res.chineseMeanings;
      if (examples.length === 0) examples = hit.res.examples || [];
    }

    // The suggest index has short explanations for bases missing from kc.
    if (chineseMeanings.length === 0 && candidates.length > 0) {
      const pool = candidates.slice(0, 3);
      const suggestResults = await Promise.all(pool.map((candidate) => fetchYoudaoSuggestKo(candidate)));
      const hitIndex = suggestResults.findIndex((res) => res?.chineseMeanings?.length);
      if (hitIndex >= 0) {
        lemma = pool[hitIndex];
        chineseMeanings = suggestResults[hitIndex].chineseMeanings;
      }
    }

    if (chineseMeanings.length === 0 && suggestRes?.chineseMeanings?.length) {
      chineseMeanings = suggestRes.chineseMeanings;
    }
  }

  if (chineseMeanings.length === 0) {
    const google = await fetchGoogleDict(word, true, 'ko');
    const translation = google?.translation || (await fetchMyMemory(word, 'ko'));
    if (translation && translation.toLowerCase() !== word.toLowerCase()) {
      chineseMeanings = [{ pos: '释义', meanings: [translation] }];
    }
    if (examples.length === 0 && google?.examples?.length) examples = google.examples;
  }

  if (chineseMeanings.length === 0) return null;

  const audioUrl = buildYoudaoKoVoiceUrl(word);
  const entry = {
    v: CACHE_VERSION,
    lang: 'ko',
    word,
    isPhrase: false,
    wordCount: 1,
    lemma: lemma && lemma !== word ? lemma : '',
    contractionNote: '',
    reading: '',
    phoneticUs: '',
    phoneticUk: '',
    audioUs: audioUrl,
    audioUk: audioUrl,
    chineseMeanings,
    chineseSummary: formatChineseSummary(chineseMeanings, ''),
    examples: Array.isArray(examples) ? examples.slice(0, MAX_EXAMPLES) : [],
    source: 'ko'
  };

  await saveToCache(cacheKey, entry);
  return attachPreferredAccent(entry, accent, 'ko');
}

export async function lookupKoreanPhrase(rawText, accent = 'us') {
  const text = normalizeKoText(rawText);
  if (!text || text.length > MAX_PHRASE_CHARS) return null;

  const wordCount = KO_LANG ? KO_LANG.countWords(text) : text.split(/\s+/).filter(Boolean).length;
  if (wordCount < 2) return lookupKoreanWord(text, accent);

  const cacheKey = `${KO_PHRASE_CACHE_PREFIX}${text}`;
  const cached = await readPhraseCache(cacheKey, accent);
  if (cached) return cached;

  const [primary, google] = await Promise.all([
    fetchYoudaoKo(text),
    fetchGoogleDict(text, true, 'ko')
  ]);

  let translation = google?.translation || '';
  if (!translation) translation = await fetchMyMemory(text, 'ko');
  if (translation && translation.toLowerCase() === text.toLowerCase()) translation = '';

  const groups = [];
  if (translation) groups.push({ pos: '释义', meanings: [translation] });
  if (primary?.chineseMeanings?.length) {
    for (const group of primary.chineseMeanings) {
      groups.push({ pos: group.pos || '短语', meanings: group.meanings });
    }
  }

  const chineseMeanings = mergeMeaningGroups(groups);
  if (chineseMeanings.length === 0) return null;

  const audioUrl = buildYoudaoKoVoiceUrl(text);
  const entry = {
    v: CACHE_VERSION,
    lang: 'ko',
    word: text,
    isPhrase: true,
    wordCount,
    lemma: '',
    contractionNote: '',
    reading: '',
    phoneticUs: '',
    phoneticUk: '',
    audioUs: audioUrl,
    audioUk: audioUrl,
    chineseMeanings,
    chineseSummary: formatChineseSummary(chineseMeanings, translation),
    examples: primary?.examples ? primary.examples.slice(0, MAX_EXAMPLES) : [],
    source: 'ko-phrase'
  };

  await saveToCache(cacheKey, entry);
  return attachPreferredAccent(entry, accent, 'ko-phrase');
}

export async function lookupWord(rawWord, accent = 'us', lang = 'en') {
  if (lang === 'ja') return lookupJapaneseWord(rawWord, accent);
  if (lang === 'ko') return lookupKoreanWord(rawWord, accent);
  const clean = String(rawWord || '')
    .replace(/’/g, "'")
    .trim()
    .replace(/^[^a-zA-Z]+|[^a-zA-Z]+$/g, '')
    .toLowerCase();

  if (!clean) {
    return null;
  }

  // Check in-memory cache
  if (memDictCache.has(clean)) {
    const hit = memDictCache.get(clean);
    if (hit?.v === CACHE_VERSION) {
      return attachPreferredAccent(hit, accent, 'cache');
    }
  }

  // Check persistent cache (skip older v1 entries without full meanings/examples)
  const stored = await getPersistedCache();
  if (stored[clean] && stored[clean].v === CACHE_VERSION && stored[clean].chineseSummary) {
    memDictCache.set(clean, stored[clean]);
    return attachPreferredAccent(stored[clean], accent, 'cache');
  }

  const candidates = getWordCandidates(clean);
  const localHit = lookupMiniDict(candidates);
  const isContraction = Boolean(CONTRACTION_MAP[clean]);

  // Run primary online lookups in parallel
  const [youdaoRes, googleRes] = await Promise.all([
    fetchYoudaoDetail(clean),
    fetchGoogleDict(clean, true)
  ]);

  let finalYoudao = youdaoRes;
  let lemmaYoudao = null;
  let resolvedLemma = '';

  // If Youdao ec missed meanings or examples for an inflected form, also check the lemma candidate
  if (
    !isContraction &&
    candidates.length > 1 &&
    (!finalYoudao?.chineseMeanings?.length || !finalYoudao?.examples?.length)
  ) {
    const lemma = candidates[1];
    lemmaYoudao = await fetchYoudaoDetail(lemma);
    if (lemmaYoudao) {
      if (!finalYoudao?.chineseMeanings?.length && lemmaYoudao.chineseMeanings?.length) {
        resolvedLemma = lemma;
        finalYoudao = {
          ...(finalYoudao || {}),
          matchedWord: finalYoudao?.matchedWord || lemmaYoudao.matchedWord,
          phoneticUs: finalYoudao?.phoneticUs || '',
          phoneticUk: finalYoudao?.phoneticUk || '',
          chineseMeanings: lemmaYoudao.chineseMeanings,
          webMeanings: finalYoudao?.webMeanings || lemmaYoudao.webMeanings,
          examples: finalYoudao?.examples?.length ? finalYoudao.examples : lemmaYoudao.examples
        };
      } else if (!finalYoudao?.examples?.length && lemmaYoudao.examples?.length) {
        finalYoudao = {
          ...(finalYoudao || {}),
          examples: lemmaYoudao.examples
        };
      }
    }
  }

  // Determine complete Chinese meanings (no truncation)
  let chineseMeanings = [];
  if (finalYoudao?.chineseMeanings?.length) {
    chineseMeanings = finalYoudao.chineseMeanings;
  } else if (isContraction && localHit?.matchedWord === clean && localHit.chineseMeanings?.length) {
    chineseMeanings = localHit.chineseMeanings;
  } else if (googleRes?.chineseMeanings?.length) {
    chineseMeanings = googleRes.chineseMeanings;
  } else if (finalYoudao?.webMeanings?.length) {
    chineseMeanings = finalYoudao.webMeanings;
  } else if (localHit?.chineseMeanings?.length) {
    chineseMeanings = localHit.chineseMeanings;
  }

  let fallbackCn = '';
  if (chineseMeanings.length === 0) {
    if (googleRes?.translation && googleRes.translation.toLowerCase() !== clean) {
      fallbackCn = googleRes.translation;
      chineseMeanings = [{ pos: '', meanings: [fallbackCn] }];
    } else {
      const mm = await fetchMyMemory(clean);
      if (mm) {
        fallbackCn = mm;
        chineseMeanings = [{ pos: '', meanings: [mm] }];
      }
    }
  }

  // Collect example sentences: Youdao bilingual pairs first, then Google / DictionaryAPI fallback
  let examples = [];
  if (finalYoudao?.examples?.length) {
    examples = finalYoudao.examples;
  } else if (googleRes?.examples?.length) {
    examples = googleRes.examples;
  }

  const localExact = Boolean(localHit && localHit.matchedWord === clean);
  const missingMeaningsOrExamples = chineseMeanings.length === 0 || examples.length === 0;

  let finalDictApi = null;
  if (missingMeaningsOrExamples) {
    finalDictApi = await fetchDictionaryApi(resolvedLemma || clean);
  }

  if (examples.length === 0 && finalDictApi?.examples?.length) {
    examples = finalDictApi.examples;
  }

  const contractionNote = CONTRACTION_MAP[clean] || '';
  if (!resolvedLemma && localHit && localHit.matchedWord !== clean) {
    resolvedLemma = localHit.matchedWord;
  }

  const dictApiExact = Boolean(finalDictApi && finalDictApi.matchedWord?.toLowerCase() === clean);
  const phoneticUs =
    finalYoudao?.phoneticUs ||
    (localExact ? localHit?.phoneticUs : '') ||
    (dictApiExact ? finalDictApi?.phoneticUs : '') ||
    (!resolvedLemma ? finalDictApi?.phoneticUs : '') ||
    (!resolvedLemma ? localHit?.phoneticUs : '') ||
    '';
  const phoneticUk =
    finalYoudao?.phoneticUk ||
    (localExact ? localHit?.phoneticUk : '') ||
    (dictApiExact ? finalDictApi?.phoneticUk : '') ||
    (!resolvedLemma ? finalDictApi?.phoneticUk : '') ||
    (!resolvedLemma ? localHit?.phoneticUk : '') ||
    '';

  const audioUs = (dictApiExact && finalDictApi?.audioUs) || buildYoudaoVoiceUrl(clean, 'us');
  const audioUk = (dictApiExact && finalDictApi?.audioUk) || buildYoudaoVoiceUrl(clean, 'uk');

  const chineseSummary = formatChineseSummary(chineseMeanings, fallbackCn || localHit?.chineseSummary);

  const entry = {
    v: CACHE_VERSION,
    word: clean,
    lemma: resolvedLemma && resolvedLemma !== clean ? resolvedLemma : '',
    contractionNote,
    phoneticUs,
    phoneticUk,
    audioUs,
    audioUk,
    chineseMeanings,
    chineseSummary: chineseSummary || '未找到中文释义（可尝试联网或切换词根）',
    examples,
    source: finalYoudao || googleRes || finalDictApi ? 'online' : localHit ? 'local' : 'fallback'
  };

  if (chineseSummary) {
    await saveToCache(clean, entry);
  }

  return attachPreferredAccent(entry, accent, entry.source);
}

function normalizePhraseText(rawText) {
  return String(rawText || '')
    .replace(/[’‘]/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[^A-Za-z0-9]+/, '')
    .replace(/[^A-Za-z0-9]+$/, '')
    .trim();
}

function countPhraseWords(text) {
  const matches = String(text || '').match(PHRASE_WORD_RE);
  return matches ? matches.length : 0;
}

function getPhraseWebPrimary(webMeanings) {
  if (!Array.isArray(webMeanings)) return '';
  for (const group of webMeanings) {
    const meanings = Array.isArray(group?.meanings) ? group.meanings : [];
    for (const meaning of meanings) {
      const text = String(meaning || '').trim();
      if (text) return text;
    }
  }
  return '';
}

function buildPhraseMeanings(youdaoRes, googleRes, translation) {
  const groups = [];
  const seen = new Set();

  if (translation) {
    groups.push({ pos: '释义', meanings: [translation] });
    seen.add(translation.toLowerCase());
  }

  const appendGroups = (sourceGroups, fallbackPos) => {
    if (!Array.isArray(sourceGroups)) return;
    for (const group of sourceGroups) {
      const pos = String(group?.pos || fallbackPos || '').trim();
      const meanings = [];
      const rawMeanings = Array.isArray(group?.meanings) ? group.meanings : [];
      for (const raw of rawMeanings) {
        const meaning = String(raw || '').trim();
        if (!meaning) continue;
        const key = meaning.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        meanings.push(meaning);
        if (meanings.length >= MAX_PHRASE_TERMS_PER_GROUP) break;
      }
      if (meanings.length > 0) {
        groups.push({ pos, meanings });
      }
    }
  };

  appendGroups(googleRes?.chineseMeanings, '');
  appendGroups(youdaoRes?.chineseMeanings, '短语');
  appendGroups(youdaoRes?.webMeanings, '短语');

  return mergeMeaningGroups(groups);
}

function collectPhraseExamples(youdaoRes, googleRes) {
  const examples = [];
  const seenEn = new Set();
  const seenCn = new Set();

  if (Array.isArray(youdaoRes?.examples) && youdaoRes.examples.length > 0) {
    appendUniqueExamples(examples, seenEn, seenCn, youdaoRes.examples);
  }
  if (examples.length < MAX_EXAMPLES && Array.isArray(googleRes?.examples)) {
    appendUniqueExamples(examples, seenEn, seenCn, googleRes.examples);
  }

  return examples;
}

async function readPhraseCache(cacheKey, accent) {
  const memHit = memDictCache.get(cacheKey);
  if (memHit?.v === CACHE_VERSION && memHit.chineseSummary) {
    return attachPreferredAccent(memHit, accent, 'cache');
  }

  const store = await getPersistedCache();
  const stored = store[cacheKey];
  if (stored?.v === CACHE_VERSION && stored.chineseSummary) {
    memDictCache.set(cacheKey, stored);
    return attachPreferredAccent(stored, accent, 'cache');
  }

  return null;
}

export async function lookupPhrase(rawText, accent = 'us', lang = 'en') {
  if (lang === 'ja') return lookupJapanesePhrase(rawText, accent);
  if (lang === 'ko') return lookupKoreanPhrase(rawText, accent);

  const clean = normalizePhraseText(rawText);
  const wordCount = countPhraseWords(clean);

  if (!clean || wordCount === 0) return null;
  if (clean.length > MAX_PHRASE_CHARS) return null;
  if (wordCount < 2) return lookupWord(clean, accent);

  const cacheKey = `${PHRASE_CACHE_PREFIX}${clean.toLowerCase()}`;
  const cached = await readPhraseCache(cacheKey, accent);
  if (cached) return cached;

  const [youdaoRes, googleRes] = await Promise.all([
    fetchYoudaoDetail(clean),
    fetchGoogleDict(clean, true)
  ]);

  let translation = getPhraseWebPrimary(youdaoRes?.webMeanings) || googleRes?.translation || '';
  if (!translation) {
    translation = await fetchMyMemory(clean);
  }

  const chineseMeanings = buildPhraseMeanings(youdaoRes, googleRes, translation);
  if (chineseMeanings.length === 0) {
    const fallbackTranslation = translation || (await fetchMyMemory(clean));
    if (fallbackTranslation) {
      chineseMeanings.push({ pos: '释义', meanings: [fallbackTranslation] });
    }
  }

  const examples = collectPhraseExamples(youdaoRes, googleRes);
  const chineseSummary = formatChineseSummary(chineseMeanings, translation);

  const entry = {
    v: CACHE_VERSION,
    word: clean,
    isPhrase: true,
    wordCount,
    lemma: '',
    contractionNote: '',
    phoneticUs: '',
    phoneticUk: '',
    audioUs: buildYoudaoVoiceUrl(clean, 'us'),
    audioUk: buildYoudaoVoiceUrl(clean, 'uk'),
    chineseMeanings,
    chineseSummary: chineseSummary || '未查询到短语释义',
    examples,
    source: youdaoRes || googleRes ? 'phrase' : 'fallback'
  };

  if (chineseSummary) {
    await saveToCache(cacheKey, entry);
  }

  return attachPreferredAccent(entry, accent, entry.source);
}

function attachPreferredAccent(entry, accent, sourceOverride) {
  const isUk = accent === 'uk';
  return {
    ...entry,
    examples: Array.isArray(entry.examples) ? entry.examples.slice(0, MAX_EXAMPLES) : [],
    phonetic: (isUk ? entry.phoneticUk : entry.phoneticUs) || entry.phoneticUs || entry.phoneticUk || '',
    audioUrl: (isUk ? entry.audioUk : entry.audioUs) || buildYoudaoVoiceUrl(entry.word, accent),
    source: sourceOverride || entry.source
  };
}

export async function translateSubtitleLine(text, lang = 'en') {
  const langId = lang === 'ja' ? 'ja' : lang === 'ko' ? 'ko' : 'en';
  const clean = String(text || '').trim();
  if (!clean) return '';
  const cacheKey = `${langId}::${clean}`;
  if (memLineCache.has(cacheKey)) {
    return memLineCache.get(cacheKey);
  }

  const googleRes = await fetchGoogleDict(clean, false, langId);
  let translated = googleRes?.translation || '';
  if (!translated) {
    translated = await fetchMyMemory(clean, langId);
  }
  if (translated) {
    if (memLineCache.size > 500) {
      const firstKey = memLineCache.keys().next().value;
      memLineCache.delete(firstKey);
    }
    memLineCache.set(cacheKey, translated);
  }
  return translated;
}
