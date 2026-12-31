import {
  buildYoudaoJaVoiceUrl,
  buildYoudaoKoVoiceUrl,
  buildYoudaoVoiceUrl,
  lookupPhrase,
  lookupWord,
  translateSubtitleLine
} from './dictionary-service.js';
import { fetchSponsorSegments } from './sponsor-service.js';
import { AiProblem, AiSubtitleException, makeAiSubtitlePart } from './ai-subtitles.js';

const OFFSCREEN_PATH = 'src/offscreen/offscreen.html';
const VOCAB_KEY = 'ytlr_vocab';
const AI_KEY_STORAGE_KEY = 'ytlr_gemini_api_key';
const AI_TRACK_PREFIX = 'ytlr_ai_sub_';
const AI_INDEX_KEY = 'ytlr_ai_sub_index';
const AI_PART_MS = 5 * 60 * 1000;
const AI_MAX_TRACKS = 100;
const AI_VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const activeAiRequests = new Map();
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
  const isKo = msg.lang === 'ko';
  const word = isJa || isKo
    ? String(msg.word || '').trim()
    : String(msg.word || '').trim().toLowerCase();
  const accent = msg.accent === 'uk' ? 'uk' : 'us';
  const urls = [];
  if (msg.audioUrl) urls.push(msg.audioUrl);
  if (word) {
    const dictUrl = isKo
      ? buildYoudaoKoVoiceUrl(word)
      : isJa
        ? buildYoudaoJaVoiceUrl(word)
        : buildYoudaoVoiceUrl(word, accent);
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
      romaji: item.romaji || '',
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

async function readGeminiKey() {
  try {
    const data = await chrome.storage.local.get(AI_KEY_STORAGE_KEY);
    const key = data[AI_KEY_STORAGE_KEY];
    return typeof key === 'string' ? key.trim() : '';
  } catch (_err) {
    return '';
  }
}

function sanitizeAiTrack(track, videoId) {
  if (!track || typeof track !== 'object') return null;
  const rawParts = track.parts && typeof track.parts === 'object' ? track.parts : {};
  const parts = {};
  for (const [key, cues] of Object.entries(rawParts)) {
    const start = Number(key);
    if (!Number.isFinite(start) || start < 0 || start % AI_PART_MS !== 0) continue;
    if (!Array.isArray(cues)) continue;
    const cleaned = [];
    for (const cue of cues.slice(0, 3000)) {
      if (!cue || typeof cue !== 'object') continue;
      const startMs = Number(cue.startMs);
      const endMs = Number(cue.endMs);
      const text = String(cue.text == null ? '' : cue.text)
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 1200);
      if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs || !text) continue;
      cleaned.push({
        startMs: Math.max(0, Math.round(startMs)),
        endMs: Math.round(endMs),
        text
      });
    }
    cleaned.sort((a, b) => a.startMs - b.startMs);
    parts[String(start)] = cleaned;
  }
  const rawLanguage = String(track.language || '').trim().toLowerCase();
  const language =
    rawLanguage === 'ja' || rawLanguage === 'en' || rawLanguage === 'ko' ? rawLanguage : '';
  const rawEnd = track.endMs;
  const endMs = rawEnd != null && Number.isFinite(Number(rawEnd)) && Number(rawEnd) >= 0 ? Math.round(Number(rawEnd)) : null;
  return {
    videoId,
    language,
    parts,
    endMs,
    complete: Boolean(track.complete),
    updatedAt: Number.isFinite(Number(track.updatedAt)) ? Number(track.updatedAt) : Date.now()
  };
}

async function readAiTrack(videoId) {
  const key = AI_TRACK_PREFIX + videoId;
  try {
    const data = await chrome.storage.local.get(key);
    const track = sanitizeAiTrack(data[key], videoId);
    if (!track) return null;
    try {
      const idxData = await chrome.storage.local.get(AI_INDEX_KEY);
      const index = Array.isArray(idxData[AI_INDEX_KEY])
        ? idxData[AI_INDEX_KEY].filter((id) => typeof id === 'string')
        : [];
      const next = [videoId, ...index.filter((id) => id !== videoId)].slice(0, AI_MAX_TRACKS);
      await chrome.storage.local.set({ [AI_INDEX_KEY]: next });
    } catch (_err) {
      // A failed touch only affects how long the track stays cached.
    }
    return track;
  } catch (_err) {
    return null;
  }
}

async function saveAiTrack(videoId, track) {
  const clean = sanitizeAiTrack(track, videoId);
  if (!clean) return false;
  clean.updatedAt = Date.now();
  try {
    const idxData = await chrome.storage.local.get(AI_INDEX_KEY);
    const index = Array.isArray(idxData[AI_INDEX_KEY])
      ? idxData[AI_INDEX_KEY].filter((id) => typeof id === 'string')
      : [];
    const next = [videoId, ...index.filter((id) => id !== videoId)];
    const kept = next.slice(0, AI_MAX_TRACKS);
    const dropped = next.slice(AI_MAX_TRACKS);
    await chrome.storage.local.set({
      [AI_TRACK_PREFIX + videoId]: clean,
      [AI_INDEX_KEY]: kept
    });
    if (dropped.length > 0) {
      await chrome.storage.local.remove(dropped.map((id) => AI_TRACK_PREFIX + id));
    }
    return true;
  } catch (_err) {
    return false;
  }
}

function keepServiceWorkerAwake() {
  return setInterval(() => {
    try {
      if (chrome.runtime?.getPlatformInfo) {
        chrome.runtime.getPlatformInfo(() => void chrome.runtime.lastError);
      }
    } catch (_err) {
      // Keepalive is best-effort; a killed worker lets the content script retry.
    }
  }, 20_000);
}

async function handleAiSubtitlePart(msg) {
  const videoId = String(msg.videoId || '');
  if (!AI_VIDEO_ID_RE.test(videoId)) {
    return { ok: false, problem: AiProblem.VIDEO_UNAVAILABLE, detail: 'Invalid video id' };
  }
  const startMs = Number(msg.startMs);
  const endMs = Number(msg.endMs);
  if (
    !Number.isFinite(startMs) ||
    !Number.isFinite(endMs) ||
    startMs < 0 ||
    endMs <= startMs ||
    endMs - startMs > AI_PART_MS + 1000
  ) {
    return { ok: false, problem: AiProblem.FAILED, detail: 'Invalid part range' };
  }
  const apiKey = await readGeminiKey();
  if (!apiKey) return { ok: false, problem: AiProblem.NO_KEY };

  const requestId = String(msg.requestId || `ai-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  const controller = new AbortController();
  const previous = activeAiRequests.get(requestId);
  if (previous) previous.abort();
  activeAiRequests.set(requestId, controller);
  const keepAlive = keepServiceWorkerAwake();
  try {
    const answer = await makeAiSubtitlePart({
      apiKey,
      videoId,
      startMs,
      endMs,
      signal: controller.signal
    });
    if (answer.kind === 'pastEnd') return { ok: true, kind: 'pastEnd' };
    return {
      ok: true,
      kind: 'written',
      language: answer.language,
      rawLanguage: answer.rawLanguage,
      cues: answer.cues
    };
  } catch (error) {
    if (error instanceof AiSubtitleException) {
      return { ok: false, problem: error.problem, detail: error.message };
    }
    return {
      ok: false,
      problem: AiProblem.FAILED,
      detail: String(error?.message || error).slice(0, 300)
    };
  } finally {
    clearInterval(keepAlive);
    if (activeAiRequests.get(requestId) === controller) activeAiRequests.delete(requestId);
  }
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.target === 'offscreen') return false;

  if (msg.type === 'LOOKUP_WORD') {
    const lookupLang = msg.lang === 'ja' ? 'ja' : msg.lang === 'ko' ? 'ko' : 'en';
    lookupWord(msg.word, msg.accent || 'us', lookupLang)
      .then((entry) => sendResponse({ ok: Boolean(entry), entry }))
      .catch((err) => sendResponse({ ok: false, error: err?.message || 'Lookup failed' }));
    return true;
  }

  if (msg.type === 'LOOKUP_PHRASE') {
    const lookupLang = msg.lang === 'ja' ? 'ja' : msg.lang === 'ko' ? 'ko' : 'en';
    lookupPhrase(msg.text, msg.accent || 'us', lookupLang)
      .then((entry) => sendResponse({ ok: Boolean(entry), entry }))
      .catch((err) => sendResponse({ ok: false, error: err?.message || 'Phrase lookup failed' }));
    return true;
  }

  if (msg.type === 'TRANSLATE_LINE') {
    const lookupLang = msg.lang === 'ja' ? 'ja' : msg.lang === 'ko' ? 'ko' : 'en';
    translateSubtitleLine(msg.text, lookupLang)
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


  if (msg.type === 'OPEN_AI_SETTINGS') {
    try {
      chrome.tabs.create(
        { url: chrome.runtime.getURL('src/popup/popup.html#ai-settings') },
        () => sendResponse({ ok: !chrome.runtime.lastError })
      );
    } catch (_err) {
      sendResponse({ ok: false });
    }
    return true;
  }

  if (msg.type === 'AI_KEY_GET_STATUS') {
    readGeminiKey()
      .then((key) => sendResponse({ ok: true, configured: Boolean(key) }))
      .catch(() => sendResponse({ ok: false, configured: false }));
    return true;
  }

  if (msg.type === 'AI_KEY_SET') {
    const key = String(msg.key || '').trim();
    if (!key) {
      sendResponse({ ok: false, error: 'empty key' });
      return false;
    }
    chrome.storage.local
      .set({ [AI_KEY_STORAGE_KEY]: key })
      .then(() => sendResponse({ ok: true, configured: true }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }

  if (msg.type === 'AI_KEY_CLEAR') {
    chrome.storage.local
      .remove(AI_KEY_STORAGE_KEY)
      .then(() => sendResponse({ ok: true, configured: false }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }

  if (msg.type === 'AI_SUBTITLE_GET') {
    const videoId = String(msg.videoId || '');
    if (!AI_VIDEO_ID_RE.test(videoId)) {
      sendResponse({ ok: true, track: null });
      return false;
    }
    readAiTrack(videoId)
      .then((track) => sendResponse({ ok: true, track }))
      .catch(() => sendResponse({ ok: true, track: null }));
    return true;
  }

  if (msg.type === 'AI_SUBTITLE_SAVE') {
    const videoId = String(msg.videoId || '');
    if (!AI_VIDEO_ID_RE.test(videoId)) {
      sendResponse({ ok: false });
      return false;
    }
    saveAiTrack(videoId, msg.track)
      .then((ok) => sendResponse({ ok }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }

  if (msg.type === 'AI_SUBTITLE_PART') {
    handleAiSubtitlePart(msg)
      .then((res) => sendResponse(res))
      .catch((err) =>
        sendResponse({ ok: false, problem: AiProblem.FAILED, detail: String(err?.message || err) })
      );
    return true;
  }

  if (msg.type === 'AI_SUBTITLE_CANCEL') {
    const controller = activeAiRequests.get(String(msg.requestId || ''));
    if (controller) controller.abort();
    sendResponse({ ok: true });
    return false;
  }

  return false;
});
