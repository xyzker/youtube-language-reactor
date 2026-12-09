/*
 * SponsorBlock client (Settings -> "跳过赞助片段").
 *
 * Mirrors dual-sub-replay's SponsorSegments.kt: the request names only the first
 * 4 characters of the video ID's SHA-256 hash, so the server answers for every
 * video sharing that prefix and never learns which video is being watched.
 * Only the "sponsor" category is requested; segments are kept in memory for the
 * current service-worker lifetime and are never written to storage.
 *
 * SponsorBlock data is licensed CC BY-NC-SA 4.0; see THIRD_PARTY_NOTICES.md.
 */

const SPONSORBLOCK_HOST = 'sponsor.ajay.app';
const HASH_PREFIX_LENGTH = 4;
const MAX_REPLY_BYTES = 1024 * 1024;
const MAX_SEGMENTS = 100;
const TIMEOUT_MS = 10_000;
const CACHE_LIMIT = 20;

const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const SEGMENT_ID_RE = /^[A-Za-z0-9]{1,80}$/;

const cache = new Map();

/** First [HASH_PREFIX_LENGTH] hex characters of SHA-256(videoId). */
export async function sponsorHashPrefix(videoId) {
  const bytes = new TextEncoder().encode(videoId);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0'))
    .join('')
    .slice(0, HASH_PREFIX_LENGTH);
}

/** The only address asked: sponsor segments of the videos sharing [videoId]'s hash prefix. */
export function sponsorSegmentsUrl(prefix) {
  const url = new URL(`https://${SPONSORBLOCK_HOST}/api/skipSegments/${prefix}`);
  url.searchParams.set('categories', '["sponsor"]');
  url.searchParams.set('actionTypes', '["skip"]');
  return url.toString();
}

function normalizeSegment(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (raw.category !== 'sponsor') return null;
  if (raw.actionType && raw.actionType !== 'skip') return null;
  const times = raw.segment;
  if (!Array.isArray(times) || times.length < 2) return null;
  const start = Number(times[0]);
  const end = Number(times[1]);
  const id = String(raw.UUID || '');
  if (!SEGMENT_ID_RE.test(id)) return null;
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) return null;
  const recordedDuration = Number(raw.videoDuration);
  return {
    id,
    start,
    end,
    videoDuration: Number.isFinite(recordedDuration) && recordedDuration > 0 ? recordedDuration : 0
  };
}

/**
 * [videoId]'s sponsor segments in a hashed-prefix reply, in time order.
 * Other videos, other categories and malformed entries are left out.
 */
export function parseSponsorSegments(body, videoId) {
  let data;
  try {
    data = JSON.parse(body);
  } catch (_err) {
    return [];
  }
  if (!Array.isArray(data)) return [];

  const video = data.find((item) => item && item.videoID === videoId);
  if (!video || !Array.isArray(video.segments)) return [];

  const segments = [];
  for (const raw of video.segments) {
    const segment = normalizeSegment(raw);
    if (!segment) continue;
    segments.push(segment);
    if (segments.length >= MAX_SEGMENTS) break;
  }
  return segments.sort((a, b) => a.start - b.start);
}

function remember(videoId, segments) {
  if (cache.size >= CACHE_LIMIT) {
    const oldest = cache.keys().next().value;
    if (oldest) cache.delete(oldest);
  }
  cache.set(videoId, segments);
}

/**
 * Asks SponsorBlock for a video's sponsor segments. Resolves to an array
 * (possibly empty when SponsorBlock has none) or null when the request failed.
 */
export async function fetchSponsorSegments(videoId) {
  const id = String(videoId || '');
  if (!VIDEO_ID_RE.test(id)) return null;
  if (cache.has(id)) {
    const cached = cache.get(id);
    // Refresh LRU order.
    cache.delete(id);
    cache.set(id, cached);
    return cached;
  }

  const prefix = await sponsorHashPrefix(id);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);

  try {
    const response = await fetch(sponsorSegmentsUrl(prefix), {
      signal: controller.signal,
      credentials: 'omit',
      redirect: 'error',
      headers: { Accept: 'application/json' }
    });

    if (response.status === 404) {
      remember(id, []);
      return [];
    }
    if (!response.ok) return null;

    const declaredLength = Number(response.headers.get('content-length') || 0);
    if (declaredLength > MAX_REPLY_BYTES) return null;

    const body = await response.text();
    if (body.length > MAX_REPLY_BYTES) return null;

    const segments = parseSponsorSegments(body, id);
    remember(id, segments);
    return segments;
  } catch (_err) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
