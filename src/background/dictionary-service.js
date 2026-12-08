import { CONTRACTION_MAP, getWordCandidates } from './lemmatizer.js';
import { MINI_DICT } from './mini-dict.js';

const CACHE_STORAGE_KEY = 'ytlr_dict_cache';
const CACHE_VERSION = 2;
const MAX_STORED_ENTRIES = 1000;
const MAX_EXAMPLES = 2;
const FETCH_TIMEOUT_MS = 3500;
const PHRASE_CACHE_PREFIX = 'phrase:';
const MAX_PHRASE_CHARS = 300;
const MAX_PHRASE_TERMS_PER_GROUP = 8;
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

async function fetchGoogleDict(text, isSingleWord = true) {
  if (!isSingleWord) {
    const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=en&tl=zh-CN&dt=t&q=${encodeURIComponent(text)}`;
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

  const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=en&tl=zh-CN&dj=1&dt=t&dt=bd&dt=ex&q=${encodeURIComponent(text)}`;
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

async function fetchMyMemory(text) {
  const url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(text)}&langpair=en|zh-CN`;
  const json = await fetchJsonWithTimeout(url);
  const translated = json?.responseData?.translatedText;
  if (!translated || typeof translated !== 'string') return '';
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

export async function lookupWord(rawWord, accent = 'us') {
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

export async function lookupPhrase(rawText, accent = 'us') {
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

export async function translateSubtitleLine(text) {
  const clean = String(text || '').trim();
  if (!clean) return '';
  if (memLineCache.has(clean)) {
    return memLineCache.get(clean);
  }

  const googleRes = await fetchGoogleDict(clean, false);
  let translated = googleRes?.translation || '';
  if (!translated) {
    translated = await fetchMyMemory(clean);
  }
  if (translated) {
    if (memLineCache.size > 500) {
      const firstKey = memLineCache.keys().next().value;
      memLineCache.delete(firstKey);
    }
    memLineCache.set(clean, translated);
  }
  return translated;
}
