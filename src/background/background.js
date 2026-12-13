import {
  buildYoudaoJaVoiceUrl,
  buildYoudaoVoiceUrl,
  lookupPhrase,
  lookupWord,
  translateSubtitleLine
} from './dictionary-service.js';
import { fetchSponsorSegments } from './sponsor-service.js';

const OFFSCREEN_PATH = 'src/offscreen/offscreen.html';
const VOCAB_KEY = 'ytlr_vocab';
let creatingOffscreen = null;

async function ensureOffscreenDocument() {
  if (!chrome.offscreen?.createDocument) {
    return false;
  }

  try {
    if (typeof chrome.runtime.getContexts === 'function') {
      const existing = await chrome.runtime.getContexts({
        contextTypes: ['OFFSCREEN_DOCUMENT'],
        documentUrls: [chrome.runtime.getURL(OFFSCREEN_PATH)]
      });
      if (existing.length > 0) return true;
    }

    if (!creatingOffscreen) {
      creatingOffscreen = chrome.offscreen
        .createDocument({
          url: OFFSCREEN_PATH,
          reasons: ['AUDIO_PLAYBACK'],
          justification: 'Pronounce subtitle words cleanly without page CSP restrictions.'
        })
        .catch((err) => {
          // If document already exists on older Chrome without getContexts
          if (String(err?.message || '').includes('single offscreen')) {
            return;
          }
          throw err;
        })
        .finally(() => {
          creatingOffscreen = null;
        });
    }

    await creatingOffscreen;
    return true;
  } catch (_err) {
    return false;
  }
}

async function handlePlayWordAudio(msg) {
  const ready = await ensureOffscreenDocument();
  if (!ready) return { ok: false };

  const isJa = msg.lang === 'ja';
  const word = isJa
    ? String(msg.word || '').trim()
    : String(msg.word || '').trim().toLowerCase();
  const accent = msg.accent === 'uk' ? 'uk' : 'us';
  const urls = [];
  if (msg.audioUrl) urls.push(msg.audioUrl);
  if (word) {
    const dictUrl = isJa ? buildYoudaoJaVoiceUrl(word) : buildYoudaoVoiceUrl(word, accent);
    if (dictUrl && !urls.includes(dictUrl)) urls.push(dictUrl);
  }
  if (urls.length === 0) return { ok: false };

  try {
    const res = await chrome.runtime.sendMessage({
      target: 'offscreen',
      type: 'PLAY_AUDIO',
      urls,
      rate: msg.rate || 1.0
    });
    return { ok: Boolean(res?.ok) };
  } catch (_err) {
    return { ok: false };
  }
}

async function getVocabList() {
  const data = await chrome.storage.local.get(VOCAB_KEY);
  return Array.isArray(data[VOCAB_KEY]) ? data[VOCAB_KEY] : [];
}

async function saveVocabItem(item) {
  if (!item || !item.word) return [];
  const list = await getVocabList();
  const wordKey = item.word.toLowerCase();
  const filtered = list.filter((w) => w.word?.toLowerCase() !== wordKey);
  const next = [
    {
      word: wordKey,
      phonetic: item.phonetic || '',
      chineseSummary: item.chineseSummary || '',
      context: item.context || '',
      savedAt: Date.now()
    },
    ...filtered
  ].slice(0, 2000);
  await chrome.storage.local.set({ [VOCAB_KEY]: next });
  return next;
}

async function removeVocabItem(word) {
  const list = await getVocabList();
  const wordKey = String(word || '').toLowerCase();
  const next = list.filter((w) => w.word?.toLowerCase() !== wordKey);
  await chrome.storage.local.set({ [VOCAB_KEY]: next });
  return next;
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.target === 'offscreen') return false;

  if (msg.type === 'LOOKUP_WORD') {
    lookupWord(msg.word, msg.accent || 'us', msg.lang === 'ja' ? 'ja' : 'en')
      .then((entry) => sendResponse({ ok: Boolean(entry), entry }))
      .catch((err) => sendResponse({ ok: false, error: err?.message || 'Lookup failed' }));
    return true;
  }

  if (msg.type === 'LOOKUP_PHRASE') {
    lookupPhrase(msg.text, msg.accent || 'us', msg.lang === 'ja' ? 'ja' : 'en')
      .then((entry) => sendResponse({ ok: Boolean(entry), entry }))
      .catch((err) => sendResponse({ ok: false, error: err?.message || 'Phrase lookup failed' }));
    return true;
  }

  if (msg.type === 'TRANSLATE_LINE') {
    translateSubtitleLine(msg.text, msg.lang === 'ja' ? 'ja' : 'en')
      .then((translation) => sendResponse({ ok: Boolean(translation), translation }))
      .catch(() => sendResponse({ ok: false, translation: '' }));
    return true;
  }

  if (msg.type === 'GET_SPONSOR_SEGMENTS') {
    fetchSponsorSegments(msg.videoId)
      .then((segments) => sendResponse({ ok: Boolean(segments), segments: segments || [] }))
      .catch(() => sendResponse({ ok: false, segments: [] }));
    return true;
  }

  if (msg.type === 'PLAY_WORD_AUDIO') {
    handlePlayWordAudio(msg)
      .then((res) => sendResponse(res))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }

  if (msg.type === 'STOP_WORD_AUDIO') {
    chrome.runtime
      .sendMessage({ target: 'offscreen', type: 'STOP_AUDIO' })
      .catch(() => {});
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === 'GET_VOCAB') {
    getVocabList()
      .then((list) => sendResponse({ ok: true, list }))
      .catch(() => sendResponse({ ok: false, list: [] }));
    return true;
  }

  if (msg.type === 'SAVE_VOCAB') {
    saveVocabItem(msg.item)
      .then((list) => sendResponse({ ok: true, list }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }

  if (msg.type === 'REMOVE_VOCAB') {
    removeVocabItem(msg.word)
      .then((list) => sendResponse({ ok: true, list }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }

  return false;
});
