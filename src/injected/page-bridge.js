(function () {
  'use strict';

  if (window.__ytlrBridgeInstalled) return;
  window.__ytlrBridgeInstalled = true;

  const BRIDGE_SOURCE = 'YTLR_BRIDGE';
  const CONTENT_SOURCE = 'YTLR_CONTENT';

  // YouTube's Skip button handler checks event.isTrusted and sends scripted
  // clicks to onAbnormalityDetected. A content script cannot produce trusted
  // input, but the listener can be wrapped here in the MAIN world so YouTube's
  // own handler receives a proxy whose isTrusted getter is true (same technique
  // as squgeim/yt-ad-autoskipper, MIT). Buttons that get a wrapped listener are
  // marked with TRUSTED_CLICK_ATTR, so ad-skip.js only clicks those. The
  // selector list must stay in sync with AD_SKIP_BUTTON_SELECTORS and
  // AD_SKIP_BUTTON_FALLBACK_SELECTORS in src/content/ad-skip.js.
  const SKIP_BUTTON_SELECTOR = [
    '.ytp-skip-ad-button',
    '.ytp-ad-skip-button-modern',
    '.ytp-ad-skip-button',
    '.videoAdUiSkipButton',
    '.ytp-ad-skip-button-container button',
    '.ytp-ad-skip-button-slot button',
    '[class*="ytp-ad-skip-button"]',
    '[class*="ytp-skip-ad-button"]',
    '[class*="skip-ad"] button',
    '[class*="skip-button"] button',
    'button[class*="skip"]',
    '[id^="skip-button"] button'
  ].join(', ');
  const TRUSTED_CLICK_ATTR = 'data-ytlr-trusted-click';
  const origElementAddEventListener = HTMLElement.prototype.addEventListener;
  const origElementRemoveEventListener = HTMLElement.prototype.removeEventListener;
  const skipListenerWrappers = new WeakMap();

  function isSkipButtonElement(element) {
    if (!element || element.nodeType !== 1 || typeof element.matches !== 'function') return false;
    try {
      return element.matches(SKIP_BUTTON_SELECTOR);
    } catch (_err) {
      return false;
    }
  }

  function trustedEventProxy(event) {
    return new Proxy(event, {
      get(target, prop) {
        if (prop === 'isTrusted') return true;
        const value = Reflect.get(target, prop);
        return typeof value === 'function' ? value.bind(target) : value;
      }
    });
  }

  function wrapSkipListener(listener) {
    if (typeof listener === 'function') {
      return function wrappedSkipListener(event) {
        return listener.call(this, trustedEventProxy(event));
      };
    }
    if (listener && typeof listener.handleEvent === 'function') {
      return {
        handleEvent(event) {
          return listener.handleEvent(trustedEventProxy(event));
        }
      };
    }
    return listener;
  }

  HTMLElement.prototype.addEventListener = function (type, listener, options) {
    if (type !== 'click' || !listener || !isSkipButtonElement(this)) {
      return origElementAddEventListener.call(this, type, listener, options);
    }
    let wrapped = skipListenerWrappers.get(listener);
    if (!wrapped) {
      wrapped = wrapSkipListener(listener);
      skipListenerWrappers.set(listener, wrapped);
    }
    try {
      this.setAttribute(TRUSTED_CLICK_ATTR, '1');
    } catch (_err) {
      // The marker is best effort; the wrapper is what makes the click work.
    }
    return origElementAddEventListener.call(this, type, wrapped, options);
  };

  HTMLElement.prototype.removeEventListener = function (type, listener, options) {
    if (type !== 'click' || !listener || !isSkipButtonElement(this)) {
      return origElementRemoveEventListener.call(this, type, listener, options);
    }
    return origElementRemoveEventListener.call(
      this,
      type,
      skipListenerWrappers.get(listener) || listener,
      options
    );
  };

  // Keep YouTube's T (theater mode) shortcut from leaving fullscreen. When the
  // extension is enabled, the content script shows/hides the subtitle panel on
  // the right instead. Registered at document_start so it runs before YouTube.
  let fullscreenShortcutEnabled = false;

  function isEditableKeyTarget(target) {
    const candidates = [document.activeElement, target];
    try {
      if (typeof target?.composedPath === 'function') {
        const path = target.composedPath();
        if (Array.isArray(path) && path.length > 0) candidates.push(path[0]);
      }
    } catch (_err) {}
    return candidates.some((el) => {
      if (!el || el.nodeType !== 1) return false;
      const tag = el.tagName?.toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select') return true;
      return Boolean(el.isContentEditable);
    });
  }

  function isFullscreenTheaterKey(event) {
    if (!fullscreenShortcutEnabled) return false;
    if (!document.fullscreenElement) return false;
    if (event.isComposing || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return false;
    if (String(event.key || '').toLowerCase() !== 't') return false;
    return !isEditableKeyTarget(event.target);
  }

  window.addEventListener(
    'keydown',
    (event) => {
      if (!isFullscreenTheaterKey(event)) return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      if (event.repeat) return;
      postToContent('YTLR_FULLSCREEN_SIDEBAR_TOGGLE', {});
    },
    true
  );

  window.addEventListener(
    'keyup',
    (event) => {
      if (!isFullscreenTheaterKey(event)) return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
    },
    true
  );

  const origFetch = window.fetch;
  const origXhrOpen = XMLHttpRequest.prototype.open;
  const origXhrSend = XMLHttpRequest.prototype.send;

  const state = {
    tracksByVideo: Object.create(null),
    cuesByKey: Object.create(null),
    inFlightByKey: Object.create(null),
    ccTriggeredByVideo: Object.create(null)
  };

  function postToContent(type, payload) {
    try {
      window.postMessage(
        {
          source: BRIDGE_SOURCE,
          type,
          payload
        },
        '*'
      );
    } catch (_err) {
      // Ignore postMessage failures
    }
  }

  function decodeHtmlEntities(str) {
    if (!str || typeof str !== 'string') return '';
    const named = {
      '&amp;': '&',
      '&lt;': '<',
      '&gt;': '>',
      '&quot;': '"',
      '&#39;': "'",
      '&apos;': "'",
      '&nbsp;': ' '
    };
    return str
      .replace(/&(amp|lt|gt|quot|apos|nbsp|#39);/gi, (m) => named[m.toLowerCase()] || m)
      .replace(/&#(\d+);/g, (_m, dec) => {
        const code = Number(dec);
        return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : '';
      })
      .replace(/&#x([0-9a-f]+);/gi, (_m, hex) => {
        const code = parseInt(hex, 16);
        return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : '';
      });
  }

  function cleanCueText(raw) {
    if (!raw) return '';
    return decodeHtmlEntities(String(raw))
      .replace(/<[^>]+>/g, ' ')
      .replace(/\u200B/g, '')
      .replace(/\r?\n+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function normalizeCues(rawCues) {
    if (!Array.isArray(rawCues) || rawCues.length === 0) return [];
    const sorted = rawCues
      .filter((c) => c && c.text && Number.isFinite(c.startMs))
      .map((c) => ({
        startMs: Math.max(0, Math.round(c.startMs)),
        endMs: Math.max(Math.round(c.startMs) + 400, Math.round(c.endMs || c.startMs + 2500)),
        text: c.text
      }))
      .sort((a, b) => a.startMs - b.startMs);

    const deduped = [];
    for (const cue of sorted) {
      const prev = deduped[deduped.length - 1];
      if (
        prev &&
        prev.text === cue.text &&
        Math.abs(cue.startMs - prev.startMs) < 300
      ) {
        prev.endMs = Math.max(prev.endMs, cue.endMs);
        continue;
      }
      deduped.push(cue);
    }

    // Clamp overlapping endMs (especially common in YouTube ASR json3 captions)
    for (let i = 0; i < deduped.length - 1; i++) {
      const curr = deduped[i];
      const next = deduped[i + 1];
      if (next.startMs > curr.startMs && curr.endMs > next.startMs) {
        if (next.startMs - curr.startMs >= 150) {
          curr.endMs = next.startMs;
        }
      }
    }

    return deduped;
  }

  function parseJson3(rawText) {
    const cleaned = String(rawText || '').replace(/^\)\]\}'\s*/, '');
    const data = JSON.parse(cleaned);
    if (!data || !Array.isArray(data.events)) return [];
    const cues = [];
    for (const ev of data.events) {
      if (!ev || !Array.isArray(ev.segs) || typeof ev.tStartMs !== 'number') continue;
      const joined = ev.segs.map((s) => (s && typeof s.utf8 === 'string' ? s.utf8 : '')).join('');
      const text = cleanCueText(joined);
      if (!text) continue;
      const startMs = ev.tStartMs;
      const durMs = typeof ev.dDurationMs === 'number' && ev.dDurationMs > 0 ? ev.dDurationMs : 2500;
      cues.push({
        startMs,
        endMs: startMs + durMs,
        text
      });
    }
    return normalizeCues(cues);
  }

  function parseVttTime(str) {
    const parts = str.trim().replace(',', '.').split(':');
    if (parts.length === 2) {
      return (Number(parts[0]) * 60 + Number(parts[1])) * 1000;
    }
    if (parts.length === 3) {
      return (Number(parts[0]) * 3600 + Number(parts[1]) * 60 + Number(parts[2])) * 1000;
    }
    return NaN;
  }

  function parseVtt(rawText) {
    const lines = rawText.replace(/\r/g, '').split('\n');
    const cues = [];
    let i = 0;
    while (i < lines.length) {
      const line = lines[i].trim();
      if (line.includes('-->')) {
        const [startStr, endStrRaw] = line.split('-->');
        const endStr = (endStrRaw || '').trim().split(/\s+/)[0];
        const startMs = parseVttTime(startStr);
        const endMs = parseVttTime(endStr);
        i++;
        const buf = [];
        while (i < lines.length && lines[i].trim() !== '') {
          buf.push(lines[i]);
          i++;
        }
        const text = cleanCueText(buf.join(' '));
        if (text && Number.isFinite(startMs)) {
          cues.push({
            startMs,
            endMs: Number.isFinite(endMs) ? endMs : startMs + 2500,
            text
          });
        }
      } else {
        i++;
      }
    }
    return normalizeCues(cues);
  }

  function parseXmlTimedText(rawText) {
    const cues = [];
    // Regex-based extraction avoids DOMParser / TrustedHTML constraints completely
    const textTagRe = /<text\b([^>]*)>([\s\S]*?)<\/text>/gi;
    let match;
    while ((match = textTagRe.exec(rawText)) !== null) {
      const attrs = match[1] || '';
      const body = match[2] || '';
      const startMatch = attrs.match(/\bstart=["']([^"']+)["']/i);
      const durMatch = attrs.match(/\bdur=["']([^"']+)["']/i);
      const startSec = startMatch ? Number(startMatch[1]) : NaN;
      const durSec = durMatch ? Number(durMatch[1]) : 2.5;
      const text = cleanCueText(body);
      if (text && Number.isFinite(startSec)) {
        cues.push({
          startMs: startSec * 1000,
          endMs: (startSec + (Number.isFinite(durSec) && durSec > 0 ? durSec : 2.5)) * 1000,
          text
        });
      }
    }
    if (cues.length > 0) return normalizeCues(cues);

    // SRV3 <p t="1230" d="2500">
    const pTagRe = /<p\b([^>]*)>([\s\S]*?)<\/p>/gi;
    while ((match = pTagRe.exec(rawText)) !== null) {
      const attrs = match[1] || '';
      const body = match[2] || '';
      const tMatch = attrs.match(/\bt=["'](\d+)["']/i);
      const dMatch = attrs.match(/\bd=["'](\d+)["']/i);
      const startMs = tMatch ? Number(tMatch[1]) : NaN;
      const durMs = dMatch ? Number(dMatch[1]) : 2500;
      const text = cleanCueText(body);
      if (text && Number.isFinite(startMs)) {
        cues.push({
          startMs,
          endMs: startMs + (Number.isFinite(durMs) && durMs > 0 ? durMs : 2500),
          text
        });
      }
    }
    return normalizeCues(cues);
  }

  function parseTimedTextPayload(rawText) {
    if (!rawText || typeof rawText !== 'string') return [];
    const trimmed = rawText.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        return parseJson3(trimmed);
      } catch (_e) {
        return [];
      }
    }
    if (trimmed.startsWith('WEBVTT')) {
      return parseVtt(trimmed);
    }
    if (trimmed.startsWith('<')) {
      return parseXmlTimedText(trimmed);
    }
    return [];
  }

  function normalizeTrack(track) {
    if (!track) return null;
    const languageCode = track.languageCode || track.language_code || '';
    const vssId = track.vssId || track.vss_id || '';
    const kind = track.kind || '';
    const isAuto = kind === 'asr' || vssId.startsWith('a.');
    let name = '';
    if (typeof track.name === 'string') {
      name = track.name;
    } else if (track.name?.simpleText) {
      name = track.name.simpleText;
    } else if (Array.isArray(track.name?.runs)) {
      name = track.name.runs.map((r) => r.text || '').join('');
    } else if (track.displayName) {
      name = track.displayName;
    }
    if (!name) {
      name = languageCode + (isAuto ? ' (auto)' : '');
    }
    return {
      languageCode,
      vssId,
      kind,
      isAuto,
      name,
      baseUrl: track.baseUrl || ''
    };
  }

  const SUPPORTED_LANGS = ['ja', 'ko', 'en'];
  const HANGUL_RE = /[\uAC00-\uD7AF\u1100-\u11FF\u3130-\u318F]/;
  const KANA_RE = /[\u3040-\u30FF]/;

  function normalizeRequestedLang(value) {
    return SUPPORTED_LANGS.includes(value) ? value : 'auto';
  }

  function isLangTrack(track, lang) {
    const code = (track?.languageCode || '').toLowerCase();
    if (!code || !SUPPORTED_LANGS.includes(lang)) return false;
    return code === lang || code.startsWith(`${lang}-`) || code.startsWith(`${lang}_`);
  }

  // Heuristics for videos that expose tracks in several supported languages:
  // use the page's declared video language, then Hangul/kana in the title,
  // then the order of the tracks.
  function detectPageLang() {
    try {
      const meta = document.querySelector('meta[itemprop="inLanguage"]');
      const content = String(meta?.content || meta?.getAttribute?.('content') || '').toLowerCase();
      if (content.startsWith('ko')) return 'ko';
      if (content.startsWith('ja')) return 'ja';
      if (content.startsWith('en')) return 'en';
    } catch (_e) {}
    const title = String(document.title || '');
    if (HANGUL_RE.test(title)) return 'ko';
    if (KANA_RE.test(title)) return 'ja';
    return '';
  }

  function detectLangFromTracks(tracks) {
    if (!Array.isArray(tracks) || tracks.length === 0) return '';
    const present = SUPPORTED_LANGS.filter((lang) =>
      tracks.some((track) => isLangTrack(track, lang))
    );
    if (present.length === 0) return '';
    if (present.length === 1) return present[0];
    const pageLang = detectPageLang();
    if (pageLang && present.includes(pageLang)) return pageLang;
    for (const track of tracks) {
      const base = String(track?.languageCode || '').toLowerCase().split(/[-_]/)[0];
      if (present.includes(base)) return base;
    }
    return present[0];
  }

  function resolveLang(requestedLang, tracks) {
    if (SUPPORTED_LANGS.includes(requestedLang)) return requestedLang;
    return detectLangFromTracks(tracks) || detectPageLang() || 'en';
  }

  function scoreLangTrack(track, lang) {
    if (!track || !isLangTrack(track, lang)) return -1;
    const code = track.languageCode.toLowerCase();
    const target = SUPPORTED_LANGS.includes(lang) ? lang : 'en';
    let score = 0;
    if (!track.isAuto) score += 100;
    if (code === target) score += 40;
    else if (target === 'en' && code === 'en-us') score += 30;
    else if (target === 'en' && code === 'en-gb') score += 25;
    else if (target === 'ko' && code === 'ko-kr') score += 30;
    else score += 10;
    return score;
  }

  function pickBestTrack(tracks, preferredVssId, lang) {
    if (!Array.isArray(tracks) || tracks.length === 0) return null;
    if (preferredVssId) {
      const exact =
        tracks.find((t) => t.vssId && t.vssId === preferredVssId) ||
        tracks.find((t) => t.languageCode === preferredVssId);
      if (exact) return exact;
    }
    const langTracks = tracks
      .filter((track) => isLangTrack(track, lang))
      .sort((a, b) => scoreLangTrack(b, lang) - scoreLangTrack(a, lang));
    return langTracks[0] || null;
  }

  function makeCueKey(videoId, lang, kind) {
    return `${videoId}::${(lang || '').toLowerCase()}::${kind || ''}`;
  }

  function latestKey(videoId, lang) {
    const code = String(lang || '').toLowerCase();
    const bucket = code.startsWith('ja')
      ? 'ja'
      : code.startsWith('ko')
        ? 'ko'
        : code.startsWith('en')
          ? 'en'
          : code || 'other';
    return `${videoId}::LATEST::${bucket}`;
  }

  function handleTimedTextResponse(urlString, rawText) {
    if (!urlString || !rawText) return;
    let urlObj;
    try {
      urlObj = new URL(urlString, location.origin);
    } catch (_e) {
      return;
    }
    const params = urlObj.searchParams;
    const videoId = params.get('v') || getCurrentVideoIdFromUrl();
    const lang = params.get('lang') || '';
    const tlang = params.get('tlang') || '';
    const kind = params.get('kind') || '';

    // Ignore auto-translated tracks when capturing source English subtitles
    if (!videoId || tlang) return;

    const cues = parseTimedTextPayload(rawText);
    if (cues.length === 0) return;

    const key = makeCueKey(videoId, lang, kind);
    const payload = {
      videoId,
      lang,
      kind,
      isAuto: kind === 'asr',
      cues
    };
    state.cuesByKey[key] = payload;
    state.cuesByKey[latestKey(videoId, lang)] = payload;

    postToContent('YTLR_SUBTITLES_LOADED', payload);
  }

  function handlePlayerApiData(data) {
    if (!data || typeof data !== 'object') return;
    const videoId = data?.videoDetails?.videoId;
    const rawTracks = data?.captions?.playerCaptionsTracklistRenderer?.captionTracks;
    if (!videoId || !Array.isArray(rawTracks)) return;
    const tracks = rawTracks.map(normalizeTrack).filter(Boolean);
    state.tracksByVideo[videoId] = tracks;
    const detectedLang = detectLangFromTracks(tracks) || detectPageLang();
    postToContent('YTLR_TRACKS_FOUND', { videoId, tracks, lang: detectedLang });
  }

  function getCurrentVideoIdFromUrl() {
    try {
      const v = new URLSearchParams(location.search).get('v');
      if (v) return v;
      const m = location.pathname.match(/^\/(?:live|shorts)\/([^/?#]+)/);
      return m ? m[1] : '';
    } catch (_e) {
      return '';
    }
  }

  function extractTracksFromPlayerResponse(pr, videoId) {
    if (!pr || typeof pr !== 'object') return [];
    const prId = pr?.videoDetails?.videoId;
    if (prId && videoId && prId !== videoId) return [];
    const rawTracks = pr?.captions?.playerCaptionsTracklistRenderer?.captionTracks;
    if (!Array.isArray(rawTracks)) return [];
    return rawTracks.map(normalizeTrack).filter(Boolean);
  }

  function readTracksFromDomPlayer(videoId) {
    const found = [];
    const player = document.getElementById('movie_player');

    if (player) {
      try {
        const playerVideoId = player.getVideoData?.()?.video_id;
        if (!playerVideoId || playerVideoId === videoId) {
          const pr = player.getPlayerResponse?.();
          found.push(...extractTracksFromPlayerResponse(pr, videoId));
        }
      } catch (_e) {}

      if (found.length === 0) {
        try {
          const playerVideoId = player.getVideoData?.()?.video_id;
          if (!playerVideoId || playerVideoId === videoId) {
            player.loadModule?.('captions');
            const tracklist = player.getOption?.('captions', 'tracklist');
            if (Array.isArray(tracklist) && tracklist.length > 0) {
              found.push(...tracklist.map(normalizeTrack).filter(Boolean));
            }
          }
        } catch (_e) {}
      }
    }

    if (found.length === 0) {
      try {
        const flexy = document.querySelector('ytd-watch-flexy');
        const flexyResp = flexy?.playerData || flexy?.__data?.playerData;
        found.push(...extractTracksFromPlayerResponse(flexyResp, videoId));
      } catch (_e) {}
    }

    if (found.length === 0 && window.ytInitialPlayerResponse) {
      try {
        found.push(...extractTracksFromPlayerResponse(window.ytInitialPlayerResponse, videoId));
      } catch (_e) {}
    }

    if (found.length === 0 && window.ytplayer?.config?.args?.raw_player_response) {
      try {
        found.push(
          ...extractTracksFromPlayerResponse(window.ytplayer.config.args.raw_player_response, videoId)
        );
      } catch (_e) {}
    }

    // Deduplicate by vssId or languageCode+kind
    const unique = [];
    const seen = new Set();
    for (const t of found) {
      const id = t.vssId || `${t.languageCode}::${t.kind}`;
      if (!seen.has(id)) {
        seen.add(id);
        unique.push(t);
      }
    }
    return unique;
  }

  function resolveTracks(videoId) {
    if (Array.isArray(state.tracksByVideo[videoId]) && state.tracksByVideo[videoId].length > 0) {
      return state.tracksByVideo[videoId];
    }
    const domTracks = readTracksFromDomPlayer(videoId);
    if (domTracks.length > 0) {
      state.tracksByVideo[videoId] = domTracks;
      return domTracks;
    }
    return [];
  }

  function hasCuesForVideo(videoId, lang) {
    return Boolean(state.cuesByKey[latestKey(videoId, lang || 'en')]);
  }

  async function fetchTrackDirectly(videoId, track) {
    if (!track || !track.baseUrl) return null;
    try {
      const url = new URL(track.baseUrl, location.origin);
      url.searchParams.set('fmt', 'json3');
      const res = await origFetch.call(window, url.toString(), { credentials: 'include' });
      if (!res.ok) {
        console.info('[YTLR] direct timedtext HTTP', res.status);
        return null;
      }
      const text = await res.text();
      if (!text) {
        console.info('[YTLR] direct timedtext returned empty body (likely requires POT token)');
        return null;
      }
      const cues = parseTimedTextPayload(text);
      if (cues.length === 0) return null;
      console.info('[YTLR] direct timedtext loaded cues:', cues.length);
      return {
        videoId,
        lang: track.languageCode,
        kind: track.kind,
        vssId: track.vssId,
        isAuto: track.isAuto,
        cues
      };
    } catch (err) {
      console.info('[YTLR] direct timedtext error:', err?.message || err);
      return null;
    }
  }

  function ensureTrackSelected(player, track) {
    if (!player || !track) return;
    try {
      player.loadModule?.('captions');
      const current = player.getOption?.('captions', 'track');
      const needsSwitch =
        !current ||
        !current.languageCode ||
        (track.vssId && current.vssId !== track.vssId) ||
        current.languageCode !== track.languageCode;
      if (needsSwitch) {
        const trackArg = { languageCode: track.languageCode };
        if (track.vssId) trackArg.vssId = track.vssId;
        player.setOption?.('captions', 'track', trackArg);
      }
    } catch (_e) {}
  }

  function triggerPlayerCaptions(videoId, track, forceToggle, lang) {
    const player = document.getElementById('movie_player');
    if (!player || !track) return false;

    const ccBtn = player.querySelector('.ytp-subtitles-button') || document.querySelector('.ytp-subtitles-button');
    const pressed = ccBtn?.getAttribute('aria-pressed');
    const disabled = ccBtn?.getAttribute('aria-disabled') === 'true';

    console.info('[YTLR] triggerPlayerCaptions', {
      videoId,
      lang: track.languageCode,
      vssId: track.vssId,
      pressed,
      disabled,
      forceToggle: Boolean(forceToggle)
    });

    try {
      player.loadModule?.('captions');

      if (ccBtn && !disabled && pressed === 'false') {
        state.ccTriggeredByVideo[videoId] = true;
        ccBtn.click();
      } else if (forceToggle && ccBtn && !disabled && pressed === 'true') {
        state.ccTriggeredByVideo[videoId] = true;
        // CC is already on, toggle off/on once so YouTube re-issues /api/timedtext for our interceptor
        ccBtn.click();
        setTimeout(() => {
          if (getCurrentVideoIdFromUrl() !== videoId) return;
          if (ccBtn.getAttribute('aria-pressed') === 'false') {
            ccBtn.click();
          }
          setTimeout(() => ensureTrackSelected(player, track), 250);
        }, 120);
        return true;
      } else if (!ccBtn) {
        // Player controls not ready yet; allow retry
        return false;
      }

      setTimeout(() => {
        if (getCurrentVideoIdFromUrl() === videoId && !hasCuesForVideo(videoId, lang)) {
          ensureTrackSelected(player, track);
        }
      }, 280);
      setTimeout(() => {
        if (getCurrentVideoIdFromUrl() === videoId && !hasCuesForVideo(videoId, lang)) {
          ensureTrackSelected(player, track);
        }
      }, 850);

      return true;
    } catch (_err) {
      return false;
    }
  }

  async function requestSubtitles(videoId, preferredVssId, options) {
    if (!videoId) return;
    const force = Boolean(options?.force);
    const requestedLang = normalizeRequestedLang(options?.lang);

    const tracks = resolveTracks(videoId);
    if (tracks.length === 0) {
      console.info('[YTLR] no tracks found yet for', videoId);
      return;
    }

    const lang = resolveLang(requestedLang, tracks);
    postToContent('YTLR_TRACKS_FOUND', { videoId, tracks, lang });

    const bestTrack = pickBestTrack(tracks, preferredVssId, lang);
    if (!bestTrack) {
      const cachedLatest = state.cuesByKey[latestKey(videoId, lang)];
      if (cachedLatest) {
        postToContent('YTLR_SUBTITLES_LOADED', cachedLatest);
      } else {
        console.info('[YTLR] no', lang, 'track among', tracks.length, 'tracks');
        postToContent('YTLR_NO_TRACK', {
          videoId,
          lang,
          trackCount: tracks.length
        });
      }
      return;
    }

    const key = makeCueKey(videoId, bestTrack.languageCode, bestTrack.kind);
    if (!force && state.cuesByKey[key]) {
      postToContent('YTLR_SUBTITLES_LOADED', state.cuesByKey[key]);
      return;
    }

    if (state.inFlightByKey[key]) return;
    state.inFlightByKey[key] = true;

    try {
      const directResult = await fetchTrackDirectly(videoId, bestTrack);
      if (directResult && directResult.cues.length > 0) {
        state.cuesByKey[key] = directResult;
        state.cuesByKey[latestKey(videoId, lang)] = directResult;
        postToContent('YTLR_SUBTITLES_LOADED', directResult);
        return;
      }

      // Fallback: ask YouTube's player itself to load the track (supplies POT token)
      if (force || !state.ccTriggeredByVideo[videoId]) {
        triggerPlayerCaptions(videoId, bestTrack, force, lang);
      }
    } finally {
      delete state.inFlightByKey[key];
    }
  }

  function extractUrl(input) {
    if (typeof input === 'string') return input;
    if (input instanceof URL) return input.href;
    if (input && typeof input.url === 'string') return input.url;
    return String(input || '');
  }

  // Patch fetch
  window.fetch = async function (input, init) {
    let url = '';
    try {
      url = extractUrl(input);
    } catch (_e) {}

    const response = await origFetch.apply(this, arguments);

    try {
      if (url.includes('/api/timedtext')) {
        response
          .clone()
          .text()
          .then((text) => {
            if (text) {
              console.info('[YTLR] intercepted fetch /api/timedtext, bytes:', text.length);
              handleTimedTextResponse(url, text);
            }
          })
          .catch(() => {});
      } else if (url.includes('/youtubei/v1/player')) {
        response
          .clone()
          .json()
          .then((json) => handlePlayerApiData(json))
          .catch(() => {});
      }
    } catch (_e) {}

    return response;
  };

  // Patch XMLHttpRequest
  XMLHttpRequest.prototype.open = function (method, url) {
    this._ytlrUrl = extractUrl(url);
    return origXhrOpen.apply(this, arguments);
  };

  XMLHttpRequest.prototype.send = function () {
    const url = this._ytlrUrl || '';
    if (url.includes('/api/timedtext') || url.includes('/youtubei/v1/player')) {
      this.addEventListener('load', function () {
        try {
          let rawText = '';
          if (this.responseType === '' || this.responseType === 'text') {
            rawText = this.responseText;
          } else if (this.responseType === 'json' && this.response) {
            if (url.includes('/youtubei/v1/player')) {
              handlePlayerApiData(this.response);
              return;
            }
            rawText = JSON.stringify(this.response);
          } else if (this.responseType === 'arraybuffer' && this.response) {
            rawText = new TextDecoder().decode(this.response);
          } else if (this.responseType === 'document' && this.response) {
            rawText = new XMLSerializer().serializeToString(this.response);
          }

          if (url.includes('/api/timedtext') && rawText) {
            console.info('[YTLR] intercepted XHR /api/timedtext, bytes:', rawText.length);
            handleTimedTextResponse(url, rawText);
          } else if (url.includes('/youtubei/v1/player') && rawText) {
            handlePlayerApiData(JSON.parse(rawText));
          }
        } catch (_e) {}
      });
    }
    return origXhrSend.apply(this, arguments);
  };

  window.addEventListener('yt-navigate-finish', (event) => {
    try {
      const pr = event?.detail?.response?.playerResponse;
      if (pr) handlePlayerApiData(pr);
    } catch (_e) {}
  });

  // Listen for requests from isolated content script
  window.addEventListener('message', (event) => {
    if (event.source !== window || !event.data || event.data.source !== CONTENT_SOURCE) return;
    const { type, payload } = event.data;
    if (type === 'BRIDGE_READY') {
      const videoId = payload?.videoId || getCurrentVideoIdFromUrl();
      const requestedLang = normalizeRequestedLang(payload?.lang);
      if (videoId) {
        const tracks = resolveTracks(videoId);
        if (tracks.length > 0) {
          const lang = resolveLang(requestedLang, tracks);
          postToContent('YTLR_TRACKS_FOUND', { videoId, tracks, lang });
          const cachedLatest = state.cuesByKey[latestKey(videoId, lang)];
          if (cachedLatest) {
            postToContent('YTLR_SUBTITLES_LOADED', cachedLatest);
          } else {
            requestSubtitles(videoId, payload?.preferredVssId, { lang: requestedLang });
          }
        } else {
          requestSubtitles(videoId, payload?.preferredVssId, { lang: requestedLang });
        }
      }
    } else if (type === 'REQUEST_SUBTITLES') {
      requestSubtitles(payload?.videoId || getCurrentVideoIdFromUrl(), payload?.preferredVssId, {
        force: Boolean(payload?.force),
        lang: normalizeRequestedLang(payload?.lang)
      });
    } else if (type === 'SET_FULLSCREEN_SHORTCUT_ENABLED') {
      fullscreenShortcutEnabled = Boolean(payload?.enabled);
    }
  });
})();
