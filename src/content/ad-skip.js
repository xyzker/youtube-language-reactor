/*
 * Ad & sponsor skipping (mirrors dual-sub-replay's "Ads and sponsors" feature).
 *
 * Video ads: while YouTube's player shows an ad, mute the page video, play it at
 * 16x (Chrome's maximum) and jump to its end, and close overlay banner ads. The
 * jump fires as soon as YouTube's Skip button becomes visible (i.e. the ad turns
 * skippable), falls back to a short timer for unskippable ads, and is retried
 * for as long as the ad is still showing if the ad player ignores it. The
 * original sound and speed come back when the ad is gone. The Skip button is
 * also clicked once it is visible, but only after src/injected/page-bridge.js
 * (MAIN world) has wrapped its click listener and marked the button: YouTube's
 * handler checks event.isTrusted and reports scripted clicks as an abnormality
 * (onAbnormalityDetected), while the wrapped listener presents a trusted event
 * to that handler. This is the same technique as squgeim/yt-ad-autoskipper
 * (MIT) and also covers image/interstitial ads, where there is no ad video to
 * fast-forward. Unmarked buttons are never clicked. Playback rate and
 * currentTime are media properties and carry no trust requirement.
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

  // Chrome clamps playbackRate to 16x. Raising the rate makes the ad reach its
  // end sooner and makes the Skip button appear sooner, without faking input.
  const AD_PLAYBACK_RATE = 16;
  // Unskippable ads never show a Skip button, so the end jump falls back to
  // this delay after the ad (or the next ad in a row) starts.
  const AD_SEEK_AFTER_MS = 900;
  // A seek that arrives before the ad's media source is ready is silently
  // dropped, and mid-roll ads can take longer to buffer than pre-roll ones.
  // Keep asking instead of giving up; this only spaces the attempts out.
  const AD_SEEK_RETRY_MS = 500;
  const TICK_MS = 400;
  // All three implementations YouTube ships behind rollout flags, plus legacy
  // and survey variants. The MAIN-world bridge marks the buttons whose click
  // listeners it has wrapped with TRUSTED_CLICK_ATTR; we only click those.
  const AD_SKIP_BUTTON_SELECTORS = [
    '.ytp-skip-ad-button',
    '.ytp-ad-skip-button-modern',
    '.ytp-ad-skip-button',
    '.videoAdUiSkipButton',
    '.ytp-ad-skip-button-container button',
    '.ytp-ad-skip-button-slot button'
  ];
  const TRUSTED_CLICK_ATTR = 'data-ytlr-trusted-click';
  // Ad UI rendered only by the video-ad module. Some mid-roll and house ads
  // show these without leaving ad-showing on the player, so they are also used
  // as an ad signal. Banner overlays (.ytp-ad-overlay-*) are deliberately not
  // listed: those play over the real video and must not trigger muting/seeking.
  const AD_UI_SELECTORS = [
    '.ytp-ad-player-overlay',
    '.ytp-ad-player-overlay-layout',
    '.ytp-ad-duration-remaining'
  ];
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
    const video =
      root &&
      (root.querySelector('video.html5-main-video') || root.querySelector('video'));
    return (
      video ||
      document.querySelector('video.html5-main-video') ||
      document.querySelector('video')
    );
  }

  function isAdShowing(root) {
    if (!root) return false;
    if (root.classList.contains('ad-showing') || root.classList.contains('ad-interrupting')) {
      return true;
    }
    return AD_UI_SELECTORS.concat(AD_SKIP_BUTTON_SELECTORS).some((selector) =>
      Array.from(root.querySelectorAll(selector)).some(isElementShown)
    );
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
    if (element.getAttribute('aria-hidden') === 'true') return false;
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

  function hasVisibleAdSkipButton(root) {
    return AD_SKIP_BUTTON_SELECTORS.some((selector) =>
      Array.from(root.querySelectorAll(selector)).some(isElementShown)
    );
  }

  // The bridge wraps the skip button's click listener in the MAIN world and
  // marks the element. Clicking an unmarked button would take YouTube's
  // scripted-click branch (onAbnormalityDetected), so only marked buttons are
  // clicked; the rest fall back to the 16x/end-jump path above.
  function findClickableAdSkipButton(root) {
    return (
      Array.from(root.querySelectorAll(`[${TRUSTED_CLICK_ATTR}="1"]`)).find(
        isElementShown
      ) || null
    );
  }

  function tryClickAdSkipButton(root, ad) {
    if (ad.clicked) return;
    const button = findClickableAdSkipButton(root);
    if (!button) return;
    ad.clicked = true;
    try {
      button.click();
    } catch (_err) {
      ad.clicked = false;
      return;
    }
    try {
      showNote('已跳过广告');
    } catch (_err) {
      // The click is what matters; a missing player note must not retry it.
    }
  }

  function adEndTime(video) {
    const duration = video.duration;
    if (Number.isFinite(duration) && duration > 1) return duration;
    // Ad metadata can report an infinite duration while the media is loading;
    // fall back to the end of the buffered range if the player exposes one.
    try {
      if (video.seekable.length > 0) {
        const end = video.seekable.end(video.seekable.length - 1);
        if (Number.isFinite(end) && end > 1) return end;
      }
    } catch (_err) {
      // Ignore a detached media element.
    }
    return null;
  }

  function maybeSeekAdEnd(video, ad, skipReady) {
    // A visible Skip button means the ad is already over as far as YouTube is
    // concerned, so jump right away; unskippable ads wait for the fallback.
    if (!skipReady && Date.now() - ad.startedAt < AD_SEEK_AFTER_MS) return;
    // A static/interstitial ad has no ad video of its own; the page video is
    // the paused content video, and seeking it would move the viewer's place.
    if (video.paused) return;
    // The ad player can silently ignore a seek that arrives before its media
    // source is ready. Mid-roll ads can take longer to buffer than pre-roll
    // ones, so keep asking for as long as the ad is showing instead of giving
    // up after a few tries; a seek that does take effect ends the ad.
    if (Date.now() - ad.lastSeekAt < AD_SEEK_RETRY_MS) return;

    const duration = adEndTime(video);
    if (duration === null) return;

    ad.lastSeekAt = Date.now();
    try {
      video.currentTime = Math.max(0, duration - 0.1);
    } catch (_err) {
      // Retry on the next tick.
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
        lastSeekAt: 0,
        clicked: false,
        signature: adSignature(video)
      };
    }

    const ad = state.ad;
    // A new ad in a row (or the ad's metadata arriving) starts a new wait.
    const signature = adSignature(video);
    if (signature !== ad.signature) {
      ad.signature = signature;
      ad.startedAt = Date.now();
      ad.lastSeekAt = 0;
      ad.clicked = false;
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
    tryClickAdSkipButton(root, ad);
    maybeSeekAdEnd(video, ad, hasVisibleAdSkipButton(root));
  }

  function onRateChange(event) {
    const video = event.target;
    if (!(video instanceof HTMLVideoElement) || video !== getPageVideo()) return;
    if (!featureOn('skipAds') || !isAdShowing(getPlayer())) return;
    if (video.playbackRate === AD_PLAYBACK_RATE) return;
    try {
      // Some ad players reset the rate to 1 after our tick set it; put it back
      // immediately instead of waiting for the next tick.
      video.playbackRate = AD_PLAYBACK_RATE;
    } catch (_err) {
      // Retry on the next tick.
    }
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
    window.addEventListener('ratechange', onRateChange, true);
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
