/*
 * Ad & sponsor skipping (mirrors dual-sub-replay's "Ads and sponsors" feature).
 *
 * Video ads: while YouTube's player shows an ad, mute the page video, play it at
 * 4x and fast-forward it to its end once, and close overlay banner ads. The
 * original sound and speed come back when the ad is gone. YouTube's own Skip
 * button is deliberately NOT clicked: its handler checks event.isTrusted and
 * reports scripted clicks as an abnormality (onAbnormalityDetected), so a
 * content script's click() cannot skip reliably and can feed YouTube's
 * ad-block detection. Playback rate and currentTime are media properties and
 * carry no trust requirement.
 *
 * Sponsor segments: ask the background worker for SponsorBlock's "sponsor"
 * segments of the open video (hashed video ID prefix, see
 * src/background/sponsor-service.js) and jump over them once. A segment the
 * user deliberately seeks into is kept for that video; the player's own seeks
 * are still skipped. Nothing here blocks a request or edits YouTube's replies.
 *
 * Runs at document_start so a pre-roll ad is caught early; the player lookup is
 * retried by the timer, so the player not existing yet is harmless.
 */
(function () {
  'use strict';

  if (window.__ytlrAdSkipInstalled) return;
  window.__ytlrAdSkipInstalled = true;

  const { loadSettings, mergeSettings, STORAGE_KEYS } = globalThis.YTLR_SETTINGS;

  const AD_PLAYBACK_RATE = 4;
  const AD_SEEK_AFTER_MS = 900;
  const TICK_MS = 400;
  const NOTE_MS = 2500;
  const NOTE_ID = 'ytlr-skip-note';
  const MAX_SEGMENTS = 100;
  const SPONSOR_MIN_REMAINING_SEC = 0.5;
  const SPONSOR_DURATION_TOLERANCE_SEC = 3;
  const KEEP_SEEK_MIN_SEC = 1.5;
  const SKIP_COOLDOWN_MS = 2000;
  const USER_SEEK_GRACE_MS = 3000;

  const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
  const SEGMENT_ID_RE = /^[A-Za-z0-9]{1,80}$/;

  const state = {
    settings: null,
    videoId: '',
    segments: [],
    segmentsFor: '',
    segmentsLoadingFor: '',
    keptSegments: new Set(),
    lastPlayedTime: null,
    lastSkipAt: 0,
    lastSkipId: '',
    ad: null,
    noteTimer: 0
  };

  // ==================== Page helpers ====================
  function getPlayer() {
    return document.getElementById('movie_player') || document.querySelector('.html5-video-player');
  }

  function getPageVideo() {
    const root = getPlayer();
    const video = root && root.querySelector('video');
    return video || document.querySelector('video');
  }

  function isAdShowing(root) {
    return Boolean(root) && (root.classList.contains('ad-showing') || root.classList.contains('ad-interrupting'));
  }

  function featureOn(key) {
    return Boolean(state.settings?.enabled && state.settings?.[key]);
  }

  function sendRuntimeMessage(msg) {
    return new Promise((resolve) => {
      try {
        if (!chrome?.runtime?.id) {
          resolve(null);
          return;
        }
        chrome.runtime.sendMessage(msg, (response) => {
          if (chrome.runtime.lastError) {
            resolve(null);
            return;
          }
          resolve(response);
        });
      } catch (_err) {
        resolve(null);
      }
    });
  }

  function getVideoIdFromUrl() {
    try {
      const url = new URL(window.location.href);
      const host = url.hostname.toLowerCase();
      if (url.protocol !== 'https:' || (host !== 'youtube.com' && !host.endsWith('.youtube.com'))) {
        return '';
      }
      const fromQuery = url.searchParams.get('v');
      if (fromQuery && VIDEO_ID_RE.test(fromQuery)) return fromQuery;
      const parts = url.pathname.split('/').filter(Boolean);
      if (parts.length >= 2 && ['shorts', 'live', 'embed'].includes(parts[0]) && VIDEO_ID_RE.test(parts[1])) {
        return parts[1];
      }
    } catch (_err) {
      // Ignore malformed URLs.
    }
    return '';
  }

  // ==================== Video ads ====================
  function adSignature(video) {
    const source = video.currentSrc || video.src || '';
    const duration = Number.isFinite(video.duration) ? video.duration.toFixed(2) : '?';
    return `${source}|${duration}`;
  }

  function restoreAdPlayback() {
    const ad = state.ad;
    state.ad = null;
    if (!ad?.video) return;
    const video = ad.video;
    try {
      // Only undo our own speed change; the user may have changed it during the ad.
      if (Number.isFinite(ad.rate) && video.playbackRate === AD_PLAYBACK_RATE) {
        video.playbackRate = ad.rate;
      }
      if (typeof ad.muted === 'boolean') video.muted = ad.muted;
    } catch (_err) {
      // The video element may already be detached.
    }
  }

  function isElementShown(element) {
    if (!element || element.disabled || element.getClientRects().length === 0) return false;
    const rect = element.getBoundingClientRect();
    if (rect.width < 4 || rect.height < 4) return false;
    const style = window.getComputedStyle(element);
    if (style.pointerEvents === 'none') return false;
    if (style.display === 'none' || style.visibility === 'hidden') return false;
    return Number.parseFloat(style.opacity || '1') >= 0.1;
  }

  function closeAdBanner(root) {
    const close = root.querySelector(
      '.ytp-ad-overlay-close-button, .ytp-ad-overlay-close-container button'
    );
    if (!isElementShown(close)) return;
    try {
      close.click();
    } catch (_err) {
      // Ignore a detached or disabled close button.
    }
  }

  function maybeSeekAdEnd(video, ad) {
    if (ad.seeked) return;
    if (Date.now() - ad.startedAt < AD_SEEK_AFTER_MS) return;
    const duration = video.duration;
    if (!Number.isFinite(duration) || duration <= 1) return;
    ad.seeked = true;
    try {
      if (video.currentTime < duration - 0.5) {
        video.currentTime = Math.max(0, duration - 0.1);
      }
    } catch (_err) {
      // Seeking can fail while the ad's media source is still loading; retry next tick.
      ad.seeked = false;
    }
  }

  function tickAds() {
    const root = getPlayer();
    const video = getPageVideo();
    if (!featureOn('skipAds') || !isAdShowing(root) || !video) {
      restoreAdPlayback();
      return;
    }

    if (!state.ad || state.ad.video !== video) {
      restoreAdPlayback();
      state.ad = {
        video,
        rate: Number.isFinite(video.playbackRate) ? video.playbackRate : 1,
        muted: Boolean(video.muted),
        startedAt: Date.now(),
        seeked: false,
        signature: adSignature(video)
      };
    }

    const ad = state.ad;
    // A new ad in a row (or the ad's metadata arriving) starts a new wait.
    const signature = adSignature(video);
    if (signature !== ad.signature) {
      ad.signature = signature;
      ad.startedAt = Date.now();
      ad.seeked = false;
    }

    if (!video.muted) video.muted = true;
    if (video.playbackRate !== AD_PLAYBACK_RATE) {
      try {
        video.playbackRate = AD_PLAYBACK_RATE;
      } catch (_err) {
        // Some ad players briefly lock the rate; the next tick retries.
      }
    }

    closeAdBanner(root);
    maybeSeekAdEnd(video, ad);
  }

  // ==================== SponsorBlock segments ====================
  function isValidSegment(segment) {
    return Boolean(
      segment &&
        typeof segment.id === 'string' &&
        SEGMENT_ID_RE.test(segment.id) &&
        Number.isFinite(segment.start) &&
        Number.isFinite(segment.end) &&
        segment.start >= 0 &&
        segment.end > segment.start &&
        Number.isFinite(segment.videoDuration)
    );
  }

  function requestSegments(videoId) {
    if (!videoId || !featureOn('skipSponsors')) return;
    if (state.segmentsFor === videoId || state.segmentsLoadingFor === videoId) return;

    state.segmentsLoadingFor = videoId;
    sendRuntimeMessage({ type: 'GET_SPONSOR_SEGMENTS', videoId }).then((response) => {
      if (state.segmentsLoadingFor === videoId) state.segmentsLoadingFor = '';
      if (state.videoId !== videoId) return;

      state.segmentsFor = videoId;
      state.segments =
        response?.ok && Array.isArray(response.segments)
          ? response.segments.filter(isValidSegment).slice(0, MAX_SEGMENTS)
          : [];
    });
  }

  function syncVideoId() {
    const next = getVideoIdFromUrl();
    if (next === state.videoId) return;

    state.videoId = next;
    state.segments = [];
    state.segmentsFor = '';
    state.segmentsLoadingFor = '';
    state.keptSegments.clear();
    state.lastPlayedTime = null;
    state.lastSkipAt = 0;
    state.lastSkipId = '';
    hideNote();
    if (next) requestSegments(next);
  }

  function findSponsorSegment(video) {
    if (!featureOn('skipSponsors')) return null;
    if (!state.videoId || state.segmentsFor !== state.videoId) return null;
    if (isAdShowing(getPlayer())) return null;

    const time = video.currentTime;
    if (!Number.isFinite(time)) return null;
    const duration = video.duration;

    return (
      state.segments.find((segment) => {
        if (state.keptSegments.has(segment.id)) return false;
        if (
          segment.videoDuration > 0 &&
          Number.isFinite(duration) &&
          Math.abs(duration - segment.videoDuration) > SPONSOR_DURATION_TOLERANCE_SEC
        ) {
          return false;
        }
        return time >= segment.start && time < segment.end - SPONSOR_MIN_REMAINING_SEC;
      }) || null
    );
  }

  function skipSponsor(video, segment) {
    state.lastSkipAt = Date.now();
    state.lastSkipId = segment.id;
    state.lastPlayedTime = segment.end;
    try {
      video.currentTime = segment.end;
    } catch (_err) {
      // Let the next tick try again instead of treating the part as skipped.
      state.lastSkipAt = 0;
      state.lastSkipId = '';
      state.lastPlayedTime = null;
      return;
    }
    showNote('已跳过赞助片段');
  }

  function checkSponsor(video) {
    if (!featureOn('skipSponsors')) return;
    if (isAdShowing(getPlayer())) {
      state.lastPlayedTime = null;
      return;
    }
    if (video.seeking || video.readyState < 1) return;

    const segment = findSponsorSegment(video);
    if (!segment) {
      state.lastPlayedTime = video.currentTime;
      return;
    }
    // A part we skipped moments ago is not skipped again, so the player's own
    // seek back into it is not fought.
    if (segment.id !== state.lastSkipId || Date.now() - state.lastSkipAt > SKIP_COOLDOWN_MS) {
      skipSponsor(video, segment);
    }
  }

  function onTimeUpdate(event) {
    const video = event.target;
    if (!(video instanceof HTMLVideoElement) || video !== getPageVideo()) return;
    checkSponsor(video);
  }

  function onSeeking(event) {
    const video = event.target;
    if (!(video instanceof HTMLVideoElement) || video !== getPageVideo()) return;
    if (!featureOn('skipSponsors')) return;
    if (isAdShowing(getPlayer())) return;

    const segment = findSponsorSegment(video);
    if (!segment) return;
    // A jump of at least 1.5 s from the last position the video played at is
    // the user's own seek (dragging the bar, clicking a transcript line), so
    // that sponsor part is kept. Small player seeks are still skipped.
    const jumped =
      state.lastPlayedTime !== null &&
      Math.abs(video.currentTime - state.lastPlayedTime) >= KEEP_SEEK_MIN_SEC &&
      Date.now() - state.lastSkipAt > USER_SEEK_GRACE_MS;
    if (jumped) state.keptSegments.add(segment.id);
  }

  function onSeeked(event) {
    const video = event.target;
    if (!(video instanceof HTMLVideoElement) || video !== getPageVideo()) return;
    checkSponsor(video);
  }

  // ==================== Note & settings ====================
  function showNote(text) {
    const root = getPlayer();
    if (!root) return;

    let note = document.getElementById(NOTE_ID);
    if (!note) {
      note = document.createElement('div');
      note.id = NOTE_ID;
      note.className = 'ytlr-skip-note';
      note.setAttribute('role', 'status');
    }
    if (note.parentElement !== root) root.appendChild(note);
    note.textContent = text;
    note.classList.add('ytlr-skip-note-visible');

    clearTimeout(state.noteTimer);
    state.noteTimer = setTimeout(() => {
      note.classList.remove('ytlr-skip-note-visible');
    }, NOTE_MS);
  }

  function hideNote() {
    clearTimeout(state.noteTimer);
    document.getElementById(NOTE_ID)?.classList.remove('ytlr-skip-note-visible');
  }

  function applySettingsChange() {
    if (!featureOn('skipAds')) restoreAdPlayback();

    if (!featureOn('skipSponsors')) {
      state.segments = [];
      state.segmentsFor = '';
      state.segmentsLoadingFor = '';
      hideNote();
    } else if (state.videoId && state.segmentsFor !== state.videoId) {
      requestSegments(state.videoId);
    }
  }

  // ==================== Main loop ====================
  function tick() {
    syncVideoId();
    try {
      tickAds();
    } catch (_err) {
      // Never let one bad player state stop the loop.
    }
    try {
      const video = getPageVideo();
      if (video && !video.paused && !video.ended) checkSponsor(video);
    } catch (_err) {
      // Ignore a detached video.
    }
  }

  async function init() {
    try {
      state.settings = await loadSettings();
    } catch (_err) {
      state.settings = null;
    }

    syncVideoId();

    window.addEventListener('timeupdate', onTimeUpdate, true);
    window.addEventListener('seeking', onSeeking, true);
    window.addEventListener('seeked', onSeeked, true);
    window.addEventListener('yt-navigate-finish', syncVideoId);
    window.addEventListener('popstate', syncVideoId);

    if (chrome?.storage?.onChanged) {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== 'local' || !changes[STORAGE_KEYS.SETTINGS]) return;
        state.settings = mergeSettings(changes[STORAGE_KEYS.SETTINGS].newValue);
        applySettingsChange();
      });
    }

    setInterval(tick, TICK_MS);
  }

  init();
})();
