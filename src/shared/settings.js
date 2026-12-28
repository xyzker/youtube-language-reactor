(function (global) {
  'use strict';

  const FONT_PRESETS = Object.freeze([
    {
      id: 'default',
      label: 'YouTube 默认 (Roboto)',
      stack: '"YouTube Sans", "Roboto", "Segoe UI", "PingFang SC", "Microsoft YaHei", system-ui, sans-serif'
    },
    {
      id: 'system',
      label: '系统现代字体 (Segoe UI / 苹方)',
      stack: 'system-ui, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif'
    },
    {
      id: 'arial',
      label: 'Arial / Helvetica',
      stack: 'Arial, "Helvetica Neue", Helvetica, "Microsoft YaHei", sans-serif'
    },
    {
      id: 'verdana',
      label: 'Verdana (宽字距易读)',
      stack: 'Verdana, Geneva, Tahoma, "Microsoft YaHei", sans-serif'
    },
    {
      id: 'trebuchet',
      label: 'Trebuchet MS',
      stack: '"Trebuchet MS", "Segoe UI", Arial, "Microsoft YaHei", sans-serif'
    },
    {
      id: 'georgia',
      label: 'Georgia (衬线)',
      stack: 'Georgia, "Times New Roman", "Microsoft YaHei", serif'
    },
    {
      id: 'times',
      label: 'Times New Roman (经典衬线)',
      stack: '"Times New Roman", Times, Georgia, "Microsoft YaHei", serif'
    },
    {
      id: 'consolas',
      label: 'Consolas (等宽字体)',
      stack: 'Consolas, "Cascadia Mono", "Courier New", monospace'
    }
  ]);

  function getFontStack(fontId) {
    const preset = FONT_PRESETS.find((f) => f.id === fontId) || FONT_PRESETS[0];
    return preset.stack;
  }

  // Subtitle languages the extension can teach. The translation side is always
  // Simplified Chinese, so only the source (original subtitle) language varies.
  // "auto" detects English, Japanese or Korean from the video's caption tracks.
  const SOURCE_LANGS = Object.freeze([
    { id: 'auto', label: '自动检测', shortLabel: '自动', speechLang: 'en-US', name: 'Auto' },
    { id: 'en', label: '英语 (English)', shortLabel: '英', speechLang: 'en-US', name: 'English' },
    { id: 'ja', label: '日语 (日本語)', shortLabel: '日', speechLang: 'ja-JP', name: 'Japanese' },
    { id: 'ko', label: '韩语 (한국어)', shortLabel: '韩', speechLang: 'ko-KR', name: 'Korean' }
  ]);

  function normalizeSourceLang(value) {
    if (value === 'ja' || value === 'en' || value === 'ko') return value;
    return 'auto';
  }

  function getSourceLang(id) {
    const langId = normalizeSourceLang(id);
    return SOURCE_LANGS.find((item) => item.id === langId) || SOURCE_LANGS[0];
  }

  // Matches a YouTube track language code (e.g. "ja", "ja-orig", "en-US").
  function trackMatchesLang(languageCode, langId) {
    const code = String(languageCode || '').toLowerCase();
    const target = normalizeSourceLang(langId);
    if (!code || target === 'auto') return false;
    return code === target || code.startsWith(`${target}-`) || code.startsWith(`${target}_`);
  }

  // The supported source language a track code belongs to, or ''.
  function detectLangFromCode(languageCode) {
    if (trackMatchesLang(languageCode, 'ja')) return 'ja';
    if (trackMatchesLang(languageCode, 'ko')) return 'ko';
    if (trackMatchesLang(languageCode, 'en')) return 'en';
    return '';
  }

  const SETTINGS_VERSION = 2;

  const DEFAULT_SETTINGS = Object.freeze({
    enabled: true,
    settingsVersion: SETTINGS_VERSION,
    sourceLang: 'auto', // 'auto' (detect per video) | 'en' | 'ja' | 'ko'
    skipAds: true,
    skipSponsors: true,
    triggerMode: 'hover', // 'hover' (hover + click) | 'click' (click only)
    autoPronounceOnHover: true,
    autoPauseOnHover: true,
    accent: 'us', // 'us' | 'uk'
    speechRate: 1.0,
    audioEngine: 'auto', // 'auto' | 'tts'
    showLineTranslation: false,
    showSidebar: true,
    autoScrollSidebar: true,
    fontFamily: 'default',
    fontSize: 24,
    subtitlePosition: null, // null (default bottom-center) | { x: 0..1, y: 0..1 }
    keyboardShortcuts: true
  });

  const STORAGE_KEYS = Object.freeze({
    SETTINGS: 'ytlr_settings',
    VOCAB: 'ytlr_vocab',
    DICT_CACHE: 'ytlr_dict_cache'
  });

  function normalizeSubtitlePosition(pos) {
    if (!pos || typeof pos !== 'object') return null;
    const x = Number(pos.x);
    const y = Number(pos.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    return {
      x: Math.round(Math.min(1, Math.max(0, x)) * 10000) / 10000,
      y: Math.round(Math.min(1, Math.max(0, y)) * 10000) / 10000
    };
  }

  function mergeSettings(raw) {
    const rawSettings = raw && typeof raw === 'object' ? raw : {};
    const merged = Object.assign({}, DEFAULT_SETTINGS, rawSettings);
    // Version 1 stored a manual sourceLang ('en'/'ja'). Migrate those users to
    // automatic per-video detection; explicit choices made after the upgrade are
    // kept because they carry the new settingsVersion.
    if (Number(rawSettings.settingsVersion || 0) < SETTINGS_VERSION) {
      merged.sourceLang = 'auto';
    }
    merged.settingsVersion = SETTINGS_VERSION;
    merged.sourceLang = normalizeSourceLang(merged.sourceLang);
    merged.subtitlePosition = normalizeSubtitlePosition(merged.subtitlePosition);
    return merged;
  }

  async function loadSettings() {
    if (typeof chrome === 'undefined' || !chrome.storage?.local) {
      return mergeSettings();
    }
    try {
      const result = await chrome.storage.local.get(STORAGE_KEYS.SETTINGS);
      return mergeSettings(result[STORAGE_KEYS.SETTINGS]);
    } catch (_err) {
      return mergeSettings();
    }
  }

  async function saveSettings(partial) {
    const current = await loadSettings();
    const next = mergeSettings(Object.assign({}, current, partial));
    if (typeof chrome !== 'undefined' && chrome.storage?.local) {
      await chrome.storage.local.set({ [STORAGE_KEYS.SETTINGS]: next });
    }
    return next;
  }

  global.YTLR_SETTINGS = {
    DEFAULT_SETTINGS,
    FONT_PRESETS,
    SOURCE_LANGS,
    STORAGE_KEYS,
    getFontStack,
    normalizeSourceLang,
    getSourceLang,
    trackMatchesLang,
    detectLangFromCode,
    normalizeSubtitlePosition,
    mergeSettings,
    loadSettings,
    saveSettings
  };
})(typeof globalThis !== 'undefined' ? globalThis : window);
