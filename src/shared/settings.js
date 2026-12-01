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
    fontFamily: 'default',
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
    FONT_PRESETS,
    STORAGE_KEYS,
    getFontStack,
    mergeSettings,
    loadSettings,
    saveSettings
  };
})(typeof globalThis !== 'undefined' ? globalThis : window);
