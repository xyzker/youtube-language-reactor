/*
 * Ad & sponsor skipping (port of dual-sub-replay's "Ads and sponsors" feature).
 *
 * Video ads still load and play. While YouTube's player shows an ad, the page
 * video is muted and played at 4x, overlay banner ads are closed, and YouTube's
 * own Skip button is clicked once it has been shown for 100 ms (the wait
 * dual-sub-replay's app uses before it taps the button). The original sound and
 * speed come back when the ad is gone.
 *
 * YouTube's Skip handler checks event.isTrusted, so a plain scripted click is
 * ignored or reported as an abnormality. The MAIN-world bridge
 * (src/injected/page-bridge.js) wraps the Skip buttons' click listeners and
 * marks the buttons with data-ytlr-trusted-click, so only wrapped buttons are
 * clicked. A Chrome extension cannot send the OS-level touch dual-sub-replay's
 * Android app uses, so the listener wrapper is the equivalent here. Nothing
 * here blocks a request or edits a reply of the page.
 *
 * Sponsor segments: ask the background worker for SponsorBlock's "sponsor"
 * segments of the open video (hashed video ID prefix, see
 * src/background/sponsor-service.js) and jump over them once. A segment the
 * user deliberately seeks into is kept for that video; the player's own seeks
 * are still skipped.
 *
 * Runs at document_start so a pre-roll ad is caught early; the player lookup is
 * retried by the timer, so the player not existing yet is harmless.
 */
(function () {
  'use strict';

  if (window.__ytlrAdSkipInstalled) return;
  window.__ytlrAdSkipInstalled = true;

  const { loadSettings, mergeSettings, STORAGE_KEYS } = globalThis.YTLR_SETTINGS;

  // The speed an ad plays at (matches dual-sub-replay's AD_PLAYBACK_RATE).
  // Add-on authors report YouTube's ad-blocker banner at higher speeds, so do
  // not raise this. Playback rate is a media property, not fake input.
  const AD_PLAYBACK_RATE = 4;
  const TICK_MS = 400;
  // A Skip button must stay shown this long before it is clicked, like
  // dual-sub-replay's tap wait; a new button in the next ad starts it over.
  const SKIP_SHOWN_MS = 100;
  // All three implementations YouTube ships behind rollout flags, plus legacy
  // and survey variants. Also used as an ad signal.
  const AD_SKIP_BUTTON_SELECTORS = [
    '.ytp-skip-ad-button',
    '.ytp-ad-skip-button-modern',
    '.ytp-ad-skip-button',
    '.videoAdUiSkipButton',
    '.ytp-ad-skip-button-container button',
    '.ytp-ad-skip-button-slot button'
  ];
  // Broader fallbacks dual-sub-replay's app uses for renamed Skip buttons. They
  // are only searched while an ad is already showing, so they cannot mistake a
  // "Skip intro" button on a normal video for an ad. Must stay in sync with
  // SKIP_BUTTON_SELECTOR in src/injected/page-bridge.js.
  const AD_SKIP_BUTTON_FALLBACK_SELECTORS = [
    '[class*="ytp-ad-skip-button"]',
    '[class*="ytp-skip-ad-button"]',
    '[class*="skip-ad"] button',
    '[class*="skip-button"] button',
    'button[class*="skip"]',
    '[id^="skip-button"] button'
  ];
  const TRUSTED_CLICK_ATTR = 'data-ytlr-trusted-click';
  // Ad UI rendered only by the video-ad module. Some mid-roll and house ads
  // show these without leaving ad-showing on the player, so they are also used
  // as an ad signal. Banner overlays (.ytp-ad-overlay-*) are deliberately not
  // listed: those play over the real video and must not trigger muting.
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
    if (window.getComputedStyle(element).pointerEvents === 'none') return false;
    // A box around the button can hide it without hiding the button itself.
    for (let node = element; node && node.nodeType === 1; node = node.parentElement) {
      const style = window.getComputedStyle(node);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
      if (Number.parseFloat(style.opacity || '1') < 0.1) return false;
    }
    return true;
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

  // Prefers a real <button> among the shown matches, like dual-sub-replay's
  // skipButton(). Only called while an ad is showing.
  function findAdSkipButton(root) {
    const found = [];
    for (const selector of AD_SKIP_BUTTON_SELECTORS.concat(AD_SKIP_BUTTON_FALLBACK_SELECTORS)) {
      for (const element of root.querySelectorAll(selector)) {
        if (!found.includes(element) && isElementShown(element)) found.push(element);
      }
    }
    return found.find((element) => element.tagName === 'BUTTON') || found[0] || null;
  }

  // Only buttons whose click listener the MAIN-world bridge wrapped are
  // clicked; YouTube's handler then sees a trusted event (page-bridge.js).
  function tryClickAdSkipButton(button) {
    if (!button || !button.hasAttribute(TRUSTED_CLICK_ATTR)) return;
    try {
      button.click();
    } catch (_err) {
      // The next tick retries while the button stays shown.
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
        skipButton: null,
        skipSince: 0
      };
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

    // Click YouTube's Skip button once it has been shown for SKIP_SHOWN_MS; a
    // new button (the next ad in a row) is tracked on its own.
    const skipButton = findAdSkipButton(root);
    if (skipButton !== state.ad.skipButton) {
      state.ad.skipButton = skipButton;
      state.ad.skipSince = skipButton ? Date.now() : 0;
    } else if (skipButton && Date.now() - state.ad.skipSince >= SKIP_SHOWN_MS) {
      tryClickAdSkipButton(skipButton);
    }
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
