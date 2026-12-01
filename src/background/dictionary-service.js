import { CONTRACTION_MAP, getWordCandidates } from './lemmatizer.js';
import { MINI_DICT } from './mini-dict.js';

const CACHE_STORAGE_KEY = 'ytlr_dict_cache';
const MAX_STORED_ENTRIES = 1000;
const FETCH_TIMEOUT_MS = 3200;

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

function parseYoudaoExplain(explainStr) {
  if (!explainStr || typeof explainStr !== 'string') return [];
  // e.g. "n. 奔跑；跑步；v. 跑；经营"
  const segments = explainStr.split(/(?=(?:n|v|vt|vi|adj|adv|prep|conj|pron|art|num|int|aux|modal|abbr|det)\.\s)/i);
  const items = [];
  for (const seg of segments) {
    const trimmed = seg.trim().replace(/[；;]+$/, '');
    if (!trimmed) continue;
    const posMatch = trimmed.match(/^([a-z/]+\.)\s*(.+)$/i);
    if (posMatch) {
      items.push({
        pos: posMatch[1].toLowerCase(),
        meanings: posMatch[2]
          .split(/[；;]/)
          .map((s) => s.trim())
          .filter(Boolean)
      });
    } else {
      items.push({
        pos: '',
        meanings: trimmed
          .split(/[；;]/)
          .map((s) => s.trim())
          .filter(Boolean)
      });
    }
  }
  return items;
}

async function fetchYoudaoSuggest(word) {
  const url = `https://dict.youdao.com/suggest?num=3&ver=3.0&doctype=json&cache=false&le=en&q=${encodeURIComponent(word)}`;
  const json = await fetchJsonWithTimeout(url);
  const entries = json?.data?.entries;
  if (!Array.isArray(entries) || entries.length === 0) return null;

  const exact =
    entries.find((e) => e?.entry?.toLowerCase() === word.toLowerCase()) ||
    entries.find((e) => e?.entry?.toLowerCase().replace(/[^a-z']/g, '') === word.toLowerCase());
  if (!exact || !exact.explain) return null;

  return {
    matchedWord: exact.entry,
    rawExplain: exact.explain,
    chineseMeanings: parseYoudaoExplain(exact.explain)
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
    const text = (p?.text || '').trim();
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

  return {
    phoneticUs: phoneticUs || fallbackPhonetic,
    phoneticUk: phoneticUk || fallbackPhonetic,
    audioUs: audioUs || fallbackAudio,
    audioUk: audioUk || fallbackAudio
  };
}

async function fetchDictionaryApi(word) {
  const url = `https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(word)}`;
  const json = await fetchJsonWithTimeout(url);
  if (!Array.isArray(json) || json.length === 0) return null;

  const first = json[0];
  const pa = pickPhoneticAndAudio(first);
  const englishDefinitions = [];

  if (Array.isArray(first?.meanings)) {
    for (const m of first.meanings) {
      const pos = m?.partOfSpeech || '';
      const defs = Array.isArray(m?.definitions) ? m.definitions : [];
      for (const d of defs.slice(0, 2)) {
        if (d?.definition) {
          englishDefinitions.push({
            pos,
            definition: d.definition,
            example: d.example || ''
          });
        }
        if (englishDefinitions.length >= 4) break;
      }
      if (englishDefinitions.length >= 4) break;
    }
  }

  return {
    matchedWord: first?.word || word,
    ...pa,
    englishDefinitions
  };
}

async function fetchGoogleDict(text, isSingleWord = true) {
  const dtParams = isSingleWord ? '&dt=t&dt=bd' : '&dt=t';
  const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=en&tl=zh-CN${dtParams}&q=${encodeURIComponent(text)}`;
  const json = await fetchJsonWithTimeout(url);
  if (!Array.isArray(json)) return null;

  let translation = '';
  if (Array.isArray(json[0])) {
    translation = json[0]
      .map((part) => (Array.isArray(part) && typeof part[0] === 'string' ? part[0] : ''))
      .join('')
      .trim();
  }

  const chineseMeanings = [];
  if (isSingleWord && Array.isArray(json[1])) {
    for (const group of json[1]) {
      if (!Array.isArray(group)) continue;
      const posRaw = typeof group[0] === 'string' ? group[0] : '';
      const terms = Array.isArray(group[1]) ? group[1].filter((t) => typeof t === 'string').slice(0, 5) : [];
      if (terms.length > 0) {
        chineseMeanings.push({
          pos: normalizePosAbbrev(posRaw),
          meanings: terms
        });
      }
    }
  }

  if (!translation && chineseMeanings.length === 0) return null;
  return { translation, chineseMeanings };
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
        phoneticUs: row[0] || '',
        phoneticUk: row[1] || '',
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
      .slice(0, 3)
      .map((m) => `${m.pos ? m.pos + ' ' : ''}${m.meanings.slice(0, 4).join('；')}`)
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
    return attachPreferredAccent(hit, accent, 'cache');
  }

  // Check persistent cache
  const stored = await getPersistedCache();
  if (stored[clean] && stored[clean].chineseSummary) {
    memDictCache.set(clean, stored[clean]);
    return attachPreferredAccent(stored[clean], accent, 'cache');
  }

  const candidates = getWordCandidates(clean);
  const localHit = lookupMiniDict(candidates);
  const isContraction = Boolean(CONTRACTION_MAP[clean]);

  // Run online lookups for primary word in parallel
  const [dictApiRes, youdaoRes, googleRes] = await Promise.all([
    fetchDictionaryApi(clean),
    fetchYoudaoSuggest(clean),
    fetchGoogleDict(clean, true)
  ]);

  let finalDictApi = dictApiRes;
  let finalYoudao = youdaoRes;
  let resolvedLemma = '';
  const dictApiExact = Boolean(finalDictApi && finalDictApi.matchedWord?.toLowerCase() === clean);

  // If online missed the inflected form (and it's not a contraction), query the top lemma candidate
  if (!isContraction && (!finalDictApi || !finalYoudao) && candidates.length > 1) {
    const lemma = candidates[1];
    const [lemmaDict, lemmaYoudao] = await Promise.all([
      !finalDictApi ? fetchDictionaryApi(lemma) : Promise.resolve(null),
      !finalYoudao ? fetchYoudaoSuggest(lemma) : Promise.resolve(null)
    ]);
    if (!finalDictApi && lemmaDict) {
      finalDictApi = lemmaDict;
      resolvedLemma = lemma;
    }
    if (!finalYoudao && lemmaYoudao) {
      finalYoudao = lemmaYoudao;
      if (!resolvedLemma) resolvedLemma = lemma;
    }
  }

  // Determine best Chinese meanings
  let chineseMeanings = [];
  if (isContraction && localHit?.matchedWord === clean && localHit.chineseMeanings?.length) {
    chineseMeanings = localHit.chineseMeanings;
  } else if (finalYoudao?.chineseMeanings?.length) {
    chineseMeanings = finalYoudao.chineseMeanings;
  } else if (googleRes?.chineseMeanings?.length) {
    chineseMeanings = googleRes.chineseMeanings;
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

  const contractionNote = CONTRACTION_MAP[clean] || '';
  if (!resolvedLemma && localHit && localHit.matchedWord !== clean) {
    resolvedLemma = localHit.matchedWord;
  }

  const localExact = Boolean(localHit && localHit.matchedWord === clean);
  const phoneticUs =
    (dictApiExact ? finalDictApi?.phoneticUs : '') ||
    (localExact ? localHit?.phoneticUs : '') ||
    finalDictApi?.phoneticUs ||
    localHit?.phoneticUs ||
    '';
  const phoneticUk =
    (dictApiExact ? finalDictApi?.phoneticUk : '') ||
    (localExact ? localHit?.phoneticUk : '') ||
    finalDictApi?.phoneticUk ||
    localHit?.phoneticUk ||
    '';
  // Only use dictionaryapi MP3 when it matches the exact word; otherwise pronounce the exact surface word
  const audioUs = (dictApiExact && finalDictApi?.audioUs) || buildYoudaoVoiceUrl(clean, 'us');
  const audioUk = (dictApiExact && finalDictApi?.audioUk) || buildYoudaoVoiceUrl(clean, 'uk');

  const chineseSummary = formatChineseSummary(chineseMeanings, fallbackCn || localHit?.chineseSummary);

  const entry = {
    word: clean,
    lemma: resolvedLemma && resolvedLemma !== clean ? resolvedLemma : '',
    contractionNote,
    phoneticUs,
    phoneticUk,
    audioUs,
    audioUk,
    chineseMeanings,
    chineseSummary: chineseSummary || '未找到中文释义（可尝试联网或切换词根）',
    englishDefinitions: finalDictApi?.englishDefinitions || [],
    source: finalYoudao || googleRes || finalDictApi ? 'online' : localHit ? 'local' : 'fallback'
  };

  if (chineseSummary) {
    await saveToCache(clean, entry);
  }

  return attachPreferredAccent(entry, accent, entry.source);
}

function attachPreferredAccent(entry, accent, sourceOverride) {
  const isUk = accent === 'uk';
  return {
    ...entry,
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
