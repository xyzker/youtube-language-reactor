(function (global) {
  'use strict';

  const DEFAULT_SETTINGS = Object.freeze({
    enabled: true,
    triggerMode: 'hover', // 'hover' (hover + click) | 'click' (click only)
    autoPronounceOnHover: true,
    autoPauseOnHover: true,
    accent: 'us', // 'us' | 'uk'
    speechRate: 1.0,
    audioEngine: 'auto', // 'auto' | 'tts'
    showLineTranslation: false,
    showSidebar: true,
    autoScrollSidebar: true,
    fontSize: 24,
    keyboardShortcuts: true
  });

  const STORAGE_KEYS = Object.freeze({
    SETTINGS: 'ytlr_settings',
    VOCAB: 'ytlr_vocab',
    DICT_CACHE: 'ytlr_dict_cache'
  });

  function mergeSettings(raw) {
    return Object.assign({}, DEFAULT_SETTINGS, raw && typeof raw === 'object' ? raw : {});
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
    STORAGE_KEYS,
    mergeSettings,
    loadSettings,
    saveSettings
  };
})(typeof globalThis !== 'undefined' ? globalThis : window);
