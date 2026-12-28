// Gemini video-understanding subtitles, adapted from dual-sub-replay's
// AiSubtitles.kt / AiVideoSubtitles.kt. Gemini receives only the public
// YouTube watch URL and returns original-language lines for one 5-minute part.

export const AI_SUBTITLE_MODELS = Object.freeze([
  'gemini-flash-lite-latest',
  'gemini-flash-latest'
]);

export const AI_SUBTITLE_TIMEOUT_MS = 120_000;

const GEMINI_MODELS_URL = 'https://generativelanguage.googleapis.com/v1beta/models/';
const BUSY_WAITS_MS = [2_000, 5_000];

/** A line may start this much before its part, or a part-relative time is taken for one. */
const PART_EDGE_SLACK_MS = 2_000;
/** A line with no sensible end lasts this long, or until the next line. */
const DEFAULT_LINE_MS = 2_000;
/** Less than this share of a part's letters in its language's own script means the lines are in another language. */
const MIN_OWN_SCRIPT_SHARE = 0.1;

export const AiProblem = Object.freeze({
  NO_KEY: 'NO_KEY',
  INVALID_KEY: 'INVALID_KEY',
  VIDEO_UNAVAILABLE: 'VIDEO_UNAVAILABLE',
  LIMIT: 'LIMIT',
  BUSY: 'BUSY',
  NETWORK: 'NETWORK',
  REFUSED: 'REFUSED',
  UNSUPPORTED_LANG: 'UNSUPPORTED_LANG',
  FAILED: 'FAILED',
  CANCELLED: 'CANCELLED'
});

export class AiSubtitleException extends Error {
  constructor(problem, detail, cause) {
    super(detail || problem);
    this.name = 'AiSubtitleException';
    this.problem = problem;
    this.cause = cause;
  }
}

class AiSubtitleReplyException extends Error {
  constructor(message, refused = false) {
    super(message);
    this.name = 'AiSubtitleReplyException';
    this.refused = refused;
  }
}

/**
 * Times are asked as text: asked for seconds as numbers, gemini-2.5-flash wrote
 * minutes as decimals (2.484 for 2:48.4) in dual-sub-replay's 2026-11-08 test.
 */
const AI_SUBTITLE_PROMPT =
  'Write subtitles for everything spoken or sung in this video, in the language that is spoken or sung. Do not translate. ' +
  'Only videos spoken or sung in English, Japanese or Korean are supported: write the lines only when that language is English, Japanese or Korean. ' +
  "If the video is mainly spoken in another language, return an empty lines list and set language to that spoken language's BCP-47 code (for example es). " +
  'Song lyrics count: write each sung line. ' +
  'Each line has at most about 12 words and its start and end time as MM:SS.mmm (minutes:seconds.milliseconds) ' +
  'counted from the start of the whole video. Leave out music without words, sound descriptions and silence. ' +
  "Write the words you hear in that language's own writing system; never copy text shown on screen, " +
  'such as subtitles in another language. ' +
  'language is the spoken language as a BCP-47 code such as en, ja, ko or es.';

/** The Gemini generateContent body for one part: the video's address, the part, and the reply's shape. */
export function aiSubtitleRequestBody(videoId, startMs, endMs) {
  const video = {
    file_data: { file_uri: `https://www.youtube.com/watch?v=${videoId}` },
    video_metadata: {
      start_offset: `${Math.floor(startMs / 1000)}s`,
      end_offset: `${Math.floor(endMs / 1000)}s`,
      // Only the sound matters; few frames keep the request small (about 33 tokens a second).
      fps: 0.2
    }
  };
  const line = {
    type: 'OBJECT',
    properties: {
      start: { type: 'STRING' },
      end: { type: 'STRING' },
      text: { type: 'STRING' }
    },
    required: ['start', 'end', 'text']
  };
  const schema = {
    type: 'OBJECT',
    properties: {
      language: { type: 'STRING' },
      lines: { type: 'ARRAY', items: line }
    },
    required: ['language', 'lines']
  };
  return JSON.stringify({
    contents: [
      {
        parts: [video, { text: AI_SUBTITLE_PROMPT }]
      }
    ],
    generationConfig: {
      responseMimeType: 'application/json',
      responseSchema: schema,
      mediaResolution: 'MEDIA_RESOLUTION_LOW'
    }
  });
}

const REFUSAL_REASONS = new Set([
  'SAFETY',
  'RECITATION',
  'PROHIBITED_CONTENT',
  'BLOCKLIST',
  'SPII',
  'OTHER'
]);

function replyText(candidate) {
  const parts = candidate?.content?.parts;
  if (!Array.isArray(parts)) return '';
  let text = '';
  for (const part of parts) {
    if (!part || part.thought) continue;
    if (typeof part.text === 'string') text += part.text;
  }
  return text;
}

function stripCodeFence(text) {
  let value = String(text || '').trim();
  if (value.startsWith('```json')) value = value.slice('```json'.length);
  else if (value.startsWith('```')) value = value.slice('```'.length);
  if (value.endsWith('```')) value = value.slice(0, -3);
  return value.trim();
}

/** The spoken language's own script; Latin-written languages are left out (nothing to check). */
function languageScripts(language) {
  const base = String(language || '')
    .trim()
    .toLowerCase()
    .split(/[-_]/)[0];
  switch (base) {
    case 'zh':
    case 'yue':
      return [/\p{Script=Han}/u];
    case 'ja':
      return [/\p{Script=Han}/u, /\p{Script=Hiragana}/u, /\p{Script=Katakana}/u];
    case 'ko':
      return [/\p{Script=Hangul}/u, /\p{Script=Han}/u];
    case 'th':
      return [/\p{Script=Thai}/u];
    case 'ar':
    case 'fa':
    case 'ur':
      return [/\p{Script=Arabic}/u];
    case 'he':
    case 'iw':
      return [/\p{Script=Hebrew}/u];
    case 'hi':
    case 'mr':
    case 'ne':
      return [/\p{Script=Devanagari}/u];
    case 'ru':
    case 'uk':
    case 'bg':
    case 'be':
    case 'kk':
      return [/\p{Script=Cyrillic}/u];
    case 'el':
      return [/\p{Script=Greek}/u];
    default:
      return null;
  }
}

/**
 * False when Gemini named a language with its own writing system but wrote the
 * lines in other letters (for example a Chinese song with Vietnamese text
 * copied from the screen). English words in a K-pop song are fine; a part
 * almost without its own letters is not.
 */
export function writtenInLanguage(language, cues) {
  const patterns = languageScripts(language);
  if (!patterns) return true;
  let own = 0;
  let letters = 0;
  const letterRe = /\p{L}/u;
  for (const cue of cues || []) {
    for (const ch of String(cue?.text || '')) {
      if (!letterRe.test(ch)) continue;
      letters += 1;
      if (patterns.some((re) => re.test(ch))) own += 1;
    }
  }
  return letters === 0 || own >= letters * MIN_OWN_SCRIPT_SHARE;
}

/** A time Gemini wrote, in milliseconds; null when it is none of the accepted forms. */
export function parseAiSubtitleTime(raw) {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw >= 0 ? Math.trunc(raw * 1000) : null;
  }
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) return null;
  const match = /^(\d{1,3}(?::\d{1,3}){0,2})(?:[.,](\d{1,6}))?$/.exec(text);
  if (!match) return null;
  let groups = match[1].split(':');
  let fraction = match[2] || '';
  // gemini-2.5-flash has written MM:SS:mmm (milliseconds as a third colon field).
  if (groups.length === 3 && fraction === '' && groups[2].length === 3) {
    fraction = groups[2];
    groups = groups.slice(0, 2);
  }
  for (let i = 1; i < groups.length; i += 1) {
    if (Number(groups[i]) >= 60) return null;
  }
  let seconds = 0;
  for (const part of groups) seconds = seconds * 60 + Number(part);
  const millis = fraction ? Number((fraction + '00').slice(0, 3)) : 0;
  return seconds * 1000 + millis;
}

/** The lines in [lines] as cues in the video, in time order. */
export function aiSubtitleCues(lines, partStartMs, partEndMs) {
  const raw = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!line || typeof line !== 'object') continue;
    const start = parseAiSubtitleTime(line.start);
    if (start == null) continue;
    const text = String(line.text == null ? '' : line.text)
      .replace(/\s+/g, ' ')
      .trim();
    if (!text) continue;
    raw.push({ start, end: parseAiSubtitleTime(line.end), text });
  }
  if (raw.length === 0) return [];
  let minStart = raw[0].start;
  for (const item of raw) if (item.start < minStart) minStart = item.start;
  // A model asked for a part sometimes counts from the part's start.
  const shift = partStartMs > 0 && minStart < partStartMs - PART_EDGE_SLACK_MS ? partStartMs : 0;
  const inPart = raw
    .map((item) => ({
      start: item.start + shift,
      end: item.end == null ? null : item.end + shift,
      text: item.text
    }))
    .filter(
      (item) =>
        item.start >= partStartMs - PART_EDGE_SLACK_MS &&
        item.start <= partEndMs + PART_EDGE_SLACK_MS
    )
    .sort((a, b) => a.start - b.start);
  return inPart.map((item, index) => {
    const next = inPart[index + 1]?.start;
    const fallbackEnd =
      next != null && next > item.start
        ? Math.min(next, item.start + DEFAULT_LINE_MS)
        : item.start + DEFAULT_LINE_MS;
    const end = item.end != null && item.end > item.start ? item.end : fallbackEnd;
    return {
      startMs: Math.max(0, item.start),
      endMs: end,
      text: item.text
    };
  });
}

/** Reads Gemini's reply for the part; times counted from the part start are moved into the video. */
export function parseAiSubtitleReply(body, partStartMs, partEndMs) {
  let root;
  try {
    root = JSON.parse(body);
  } catch (error) {
    throw new AiSubtitleReplyException(`The reply was not JSON: ${error?.message || error}`);
  }
  const blockReason = root?.promptFeedback?.blockReason;
  if (typeof blockReason === 'string' && blockReason.trim()) {
    throw new AiSubtitleReplyException(`Gemini blocked the request: ${blockReason}`, true);
  }
  const candidate = root?.candidates?.[0];
  if (!candidate) throw new AiSubtitleReplyException('The reply had no answer.');
  const text = replyText(candidate);
  if (!text.trim()) {
    const reason = candidate.finishReason || '';
    throw new AiSubtitleReplyException(
      `The reply had no text (${reason}).`,
      REFUSAL_REASONS.has(reason)
    );
  }
  let answer;
  try {
    answer = JSON.parse(stripCodeFence(text));
  } catch (error) {
    throw new AiSubtitleReplyException(`The subtitles were not JSON: ${error?.message || error}`);
  }
  const language =
    answer && !Array.isArray(answer) && typeof answer === 'object'
      ? String(answer.language == null ? '' : answer.language).trim()
      : '';
  const lines =
    answer && !Array.isArray(answer) && typeof answer === 'object'
      ? answer.lines
      : answer;
  if (!Array.isArray(lines)) throw new AiSubtitleReplyException('The reply had no lines.');
  const cues = aiSubtitleCues(lines, partStartMs, partEndMs);
  if (!writtenInLanguage(language, cues)) {
    throw new AiSubtitleReplyException(`The lines were not written in ${language}.`, true);
  }
  return { language, cues };
}

/** What an HTTP status means for a part starting at [startMs]. */
export function aiSubtitleStatus(code, message, startMs) {
  const lower = String(message || '').toLowerCase();
  const namesKey = lower.includes('api key') || lower.includes('api_key');
  if (code >= 200 && code < 300) return 'OK';
  if (code === 401 || ((code === 400 || code === 403) && namesKey)) return 'BAD_KEY';
  if (code === 403) return 'VIDEO_UNAVAILABLE';
  if (code === 400 && startMs > 0) return 'PAST_END';
  if (code === 400 && (lower.includes('mime type') || lower.includes('video') || lower.includes('file'))) {
    return 'VIDEO_UNAVAILABLE';
  }
  if (code === 429) return 'LIMITED';
  if (code === 404 || code === 400) return 'UNKNOWN_MODEL';
  if (code >= 500) return 'BUSY';
  return 'UNKNOWN_MODEL';
}

export function normalizeSupportedLang(language) {
  const base = String(language || '')
    .trim()
    .toLowerCase()
    .split(/[-_]/)[0];
  if (base === 'en' || base === 'eng' || base === 'english') return 'en';
  if (base === 'ko' || base === 'kor' || base === 'korean' || base === '한국어') return 'ko';
  if (base === 'ja' || base === 'jp' || base === 'jpn' || base === 'japanese' || base === '日本語') return 'ja';
  return '';
}

function providerErrorMessage(body) {
  const text = String(body || '');
  if (!text.trim()) return null;
  try {
    const data = JSON.parse(text);
    const message = data?.error?.message || data?.message;
    if (typeof message === 'string' && message.trim()) return message.trim();
  } catch (_error) {
    // Not JSON: use a short raw snippet.
  }
  return text.trim().slice(0, 300);
}

function redactApiKey(text, key) {
  if (!text) return text;
  return key ? text.split(key).join('***') : text;
}

function throwIfCancelled(signal) {
  if (signal?.aborted) throw new AiSubtitleException(AiProblem.CANCELLED);
}

function sleep(ms, signal) {
  throwIfCancelled(signal);
  return new Promise((resolve, reject) => {
    const cleanup = () => signal?.removeEventListener('abort', onAbort);
    const onAbort = () => {
      clearTimeout(timer);
      cleanup();
      reject(new AiSubtitleException(AiProblem.CANCELLED));
    };
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Asks Gemini for the subtitles of one part. A model that is busy, unknown or
 * out of its free limit hands the part to the next model; a bad key, an
 * unavailable video and an unsupported language stop immediately.
 */
export async function makeAiSubtitlePart({
  apiKey,
  videoId,
  startMs,
  endMs,
  signal,
  models = AI_SUBTITLE_MODELS,
  fetchFn = fetch,
  timeoutMs = AI_SUBTITLE_TIMEOUT_MS,
  busyWaitsMs = BUSY_WAITS_MS
}) {
  const body = aiSubtitleRequestBody(videoId, startMs, endMs);
  let lastFailure = new AiSubtitleException(AiProblem.FAILED, 'No model answered.');
  for (const model of models) {
    throwIfCancelled(signal);
    for (let attempt = 0; ; attempt += 1) {
      throwIfCancelled(signal);
      const controller = new AbortController();
      let timedOut = false;
      const timeoutTimer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeoutMs);
      const onOuterAbort = () => controller.abort();
      signal?.addEventListener('abort', onOuterAbort, { once: true });

      let response;
      let rawText;
      try {
        response = await fetchFn(`${GEMINI_MODELS_URL}${model}:generateContent`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-goog-api-key': apiKey
          },
          body,
          signal: controller.signal
        });
        rawText = await response.text();
      } catch (error) {
        if (signal?.aborted) throw new AiSubtitleException(AiProblem.CANCELLED);
        if (timedOut) {
          // A slow model: the next one may be quicker.
          lastFailure = new AiSubtitleException(AiProblem.BUSY, 'Gemini timed out.');
          break;
        }
        throw new AiSubtitleException(
          AiProblem.NETWORK,
          String(error?.message || error || 'Network error'),
          error
        );
      } finally {
        clearTimeout(timeoutTimer);
        signal?.removeEventListener('abort', onOuterAbort);
      }

      const message = redactApiKey(providerErrorMessage(rawText), apiKey);
      const meaning = aiSubtitleStatus(response.status, message, startMs);
      if (meaning === 'OK') {
        try {
          const part = parseAiSubtitleReply(rawText, startMs, endMs);
          const lang = normalizeSupportedLang(part.language);
          if (!lang) {
            throw new AiSubtitleException(
              AiProblem.UNSUPPORTED_LANG,
              part.language || 'unknown language'
            );
          }
          return {
            kind: 'written',
            language: lang,
            rawLanguage: part.language,
            cues: part.cues
          };
        } catch (error) {
          if (error instanceof AiSubtitleException) throw error;
          if (error instanceof AiSubtitleReplyException) {
            lastFailure = new AiSubtitleException(
              error.refused ? AiProblem.REFUSED : AiProblem.FAILED,
              error.message,
              error
            );
            break;
          }
          lastFailure = new AiSubtitleException(
            AiProblem.FAILED,
            String(error?.message || error),
            error
          );
          break;
        }
      }
      if (meaning === 'PAST_END') return { kind: 'pastEnd' };
      if (meaning === 'BAD_KEY') {
        throw new AiSubtitleException(AiProblem.INVALID_KEY, message || 'Bad API key');
      }
      if (meaning === 'VIDEO_UNAVAILABLE') {
        throw new AiSubtitleException(AiProblem.VIDEO_UNAVAILABLE, message || 'Video unavailable');
      }
      if (meaning === 'LIMITED') {
        lastFailure = new AiSubtitleException(AiProblem.LIMIT, message || 'Rate limited');
        break;
      }
      if (meaning === 'BUSY') {
        if (attempt < busyWaitsMs.length) {
          await sleep(busyWaitsMs[attempt], signal);
          continue;
        }
        lastFailure = new AiSubtitleException(AiProblem.BUSY, message || 'Gemini busy');
        break;
      }
      // Unknown model or other 4xx: ask the next model.
      lastFailure = new AiSubtitleException(
        AiProblem.FAILED,
        message || `HTTP ${response.status}`
      );
      break;
    }
  }
  throw lastFailure;
}
