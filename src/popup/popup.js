(function () {
  'use strict';

  const { FONT_PRESETS, STORAGE_KEYS, getFontStack, loadSettings, saveSettings } = globalThis.YTLR_SETTINGS;

  let settings = null;
  let vocabList = [];

  const CHECKBOX_KEYS = [
    'enabled',
    'skipAds',
    'skipSponsors',
    'autoPronounceOnHover',
    'autoPauseOnHover',
    'showLineTranslation',
    'showSidebar',
    'keyboardShortcuts'
  ];

  const SELECT_KEYS = ['triggerMode', 'accent', 'audioEngine', 'fontFamily'];

  // With "auto" detection there is no global language, so infer the language of
  // a saved word from its script (Hangul => Korean, kana/kanji => Japanese).
  function wordLang(word) {
    if (settings?.sourceLang === 'ja') return 'ja';
    if (settings?.sourceLang === 'ko') return 'ko';
    if (settings?.sourceLang === 'en') return 'en';
    const text = String(word || '');
    if (/[\uAC00-\uD7AF\u1100-\u11FF\u3130-\u318F]/.test(text)) return 'ko';
    return /[\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF]/.test(text) ? 'ja' : 'en';
  }

  function sendMessage(msg) {
    return new Promise((resolve) => {
      chrome.runtime.sendMessage(msg, (res) => {
        if (chrome.runtime.lastError) {
          resolve(null);
          return;
        }
        resolve(res);
      });
    });
  }

  function speakFallback(word) {
    if (!word || !('speechSynthesis' in window)) return;
    window.speechSynthesis.cancel();
    setTimeout(() => {
      const u = new SpeechSynthesisUtterance(word);
      const lang = wordLang(word);
      u.lang =
        lang === 'ja'
          ? 'ja-JP'
          : lang === 'ko'
            ? 'ko-KR'
            : settings?.accent === 'uk'
              ? 'en-GB'
              : 'en-US';
      u.rate = Number(settings?.speechRate) || 1.0;
      window.speechSynthesis.speak(u);
    }, 20);
  }

  async function pronounce(word) {
    if (settings?.audioEngine === 'tts') {
      speakFallback(word);
      return;
    }
    const res = await sendMessage({
      type: 'PLAY_WORD_AUDIO',
      word,
      lang: wordLang(word),
      accent: settings?.accent || 'us',
      rate: settings?.speechRate || 1.0
    });
    if (!res?.ok) {
      speakFallback(word);
    }
  }

  function bindSettingsUI() {
    const fontFamilyEl = document.getElementById('opt-fontFamily');
    if (fontFamilyEl && Array.isArray(FONT_PRESETS)) {
      for (const preset of FONT_PRESETS) {
        const opt = document.createElement('option');
        opt.value = preset.id;
        opt.textContent = preset.label;
        opt.style.fontFamily = preset.stack;
        fontFamilyEl.appendChild(opt);
      }
      fontFamilyEl.style.fontFamily = getFontStack(settings.fontFamily);
      fontFamilyEl.addEventListener('change', () => {
        fontFamilyEl.style.fontFamily = getFontStack(fontFamilyEl.value);
      });
    }

    for (const key of CHECKBOX_KEYS) {
      const el = document.getElementById(`opt-${key}`);
      if (!el) continue;
      el.checked = Boolean(settings[key]);
      el.addEventListener('change', async () => {
        settings = await saveSettings({ [key]: el.checked });
      });
    }

    for (const key of SELECT_KEYS) {
      const el = document.getElementById(`opt-${key}`);
      if (!el) continue;
      el.value = settings[key];
      el.addEventListener('change', async () => {
        settings = await saveSettings({ [key]: el.value });
      });
    }

    const langEl = document.getElementById('opt-sourceLang');
    const accentRow = document.getElementById('row-accent');
    const syncLangUi = () => {
      if (!accentRow) return;
      // The US/UK distinction only exists for English; Japanese and Korean
      // use their own voices.
      const forcedNonEnglish = settings?.sourceLang === 'ja' || settings?.sourceLang === 'ko';
      accentRow.style.opacity = forcedNonEnglish ? '0.45' : '';
      const accentSelect = document.getElementById('opt-accent');
      if (accentSelect) accentSelect.disabled = forcedNonEnglish;
    };
    if (langEl) {
      langEl.value = settings.sourceLang || 'auto';
      langEl.addEventListener('change', async () => {
        settings = await saveSettings({ sourceLang: langEl.value });
        syncLangUi();
      });
    }
    syncLangUi();

    const rateEl = document.getElementById('opt-speechRate');
    const rateVal = document.getElementById('val-speechRate');
    if (rateEl && rateVal) {
      rateEl.value = String(settings.speechRate || 1.0);
      rateVal.textContent = `${Number(rateEl.value).toFixed(1)}x`;
      rateEl.addEventListener('input', () => {
        rateVal.textContent = `${Number(rateEl.value).toFixed(1)}x`;
      });
      rateEl.addEventListener('change', async () => {
        settings = await saveSettings({ speechRate: Number(rateEl.value) });
      });
    }

    const fontEl = document.getElementById('opt-fontSize');
    const fontVal = document.getElementById('val-fontSize');
    if (fontEl && fontVal) {
      fontEl.value = String(settings.fontSize || 24);
      fontVal.textContent = `${fontEl.value}px`;
      fontEl.addEventListener('input', () => {
        fontVal.textContent = `${fontEl.value}px`;
      });
      fontEl.addEventListener('change', async () => {
        settings = await saveSettings({ fontSize: Number(fontEl.value) });
      });
    }

    const resetPosBtn = document.getElementById('btn-resetSubtitlePos');
    const updateResetPosBtn = () => {
      if (!resetPosBtn) return;
      const hasCustom = Boolean(settings?.subtitlePosition);
      resetPosBtn.disabled = !hasCustom;
      resetPosBtn.textContent = hasCustom ? '恢复默认' : '当前默认';
    };
    if (resetPosBtn) {
      updateResetPosBtn();
      resetPosBtn.addEventListener('click', async () => {
        settings = await saveSettings({ subtitlePosition: null });
        updateResetPosBtn();
      });
    }
  }

  async function updateGeminiKeyStatus() {
    const statusEl = document.getElementById('geminiKey-status');
    const clearBtn = document.getElementById('btn-clearGeminiKey');
    const res = await sendMessage({ type: 'AI_KEY_GET_STATUS' });
    const configured = Boolean(res?.ok && res.configured);
    if (statusEl) {
      statusEl.textContent = configured
        ? '已保存 Gemini API Key（仅保存在本机浏览器）'
        : '尚未设置 Gemini API Key';
      statusEl.classList.toggle('ai-key-ok', configured);
    }
    if (clearBtn) clearBtn.disabled = !configured;
    return configured;
  }

  function bindAiKeyUi() {
    const input = document.getElementById('opt-geminiKey');
    const saveBtn = document.getElementById('btn-saveGeminiKey');
    const clearBtn = document.getElementById('btn-clearGeminiKey');
    const statusEl = document.getElementById('geminiKey-status');

    saveBtn?.addEventListener('click', async () => {
      const key = String(input?.value || '').trim();
      if (!key) {
        if (statusEl) statusEl.textContent = '请先粘贴 Gemini API Key 再保存。';
        input?.focus();
        return;
      }
      const res = await sendMessage({ type: 'AI_KEY_SET', key });
      if (res?.ok) {
        if (input) input.value = '';
        await updateGeminiKeyStatus();
      } else if (statusEl) {
        statusEl.textContent = '保存失败，请重试。';
      }
    });

    clearBtn?.addEventListener('click', async () => {
      await sendMessage({ type: 'AI_KEY_CLEAR' });
      if (input) input.value = '';
      await updateGeminiKeyStatus();
    });

    input?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        saveBtn?.click();
      }
    });

    updateGeminiKeyStatus();
  }

  function renderVocabList() {
    const listEl = document.getElementById('vocab-list');
    const countEl = document.getElementById('vocab-count');
    const query = (document.getElementById('vocab-search')?.value || '').trim().toLowerCase();

    if (countEl) countEl.textContent = String(vocabList.length);
    if (!listEl) return;

    while (listEl.firstChild) listEl.removeChild(listEl.firstChild);

    const filtered = vocabList.filter((item) => {
      if (!query) return true;
      return (
        item.word?.toLowerCase().includes(query) ||
        item.chineseSummary?.toLowerCase().includes(query) ||
        item.context?.toLowerCase().includes(query)
      );
    });

    if (filtered.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'vocab-empty';
      empty.textContent =
        vocabList.length === 0
          ? '还没有收藏生词。\n在 YouTube 字幕中点击或悬停单词，点击右上角 ☆ 或按 R 即可收藏！'
          : '没有找到匹配的生词。';
      listEl.appendChild(empty);
      return;
    }

    for (const item of filtered) {
      const card = document.createElement('div');
      card.className = 'vocab-item';

      const top = document.createElement('div');
      top.className = 'vocab-item-top';

      const wordWrap = document.createElement('div');
      wordWrap.className = 'vocab-word-wrap';

      const wordEl = document.createElement('span');
      wordEl.className = 'vocab-word';
      wordEl.textContent = item.word;
      wordWrap.appendChild(wordEl);

      if (item.phonetic) {
        const ipa = document.createElement('span');
        ipa.className = 'vocab-ipa';
        ipa.textContent = item.phonetic;
        wordWrap.appendChild(ipa);
      }

      if (wordLang(item.word) === 'ja') {
        let romaji = String(item.romaji || '').trim();
        if (!romaji && item.phonetic) {
          const convert = globalThis.YTLR_JA?.toRomaji;
          if (typeof convert === 'function') romaji = convert(item.phonetic);
        }
        if (romaji && romaji !== item.phonetic) {
          const romajiEl = document.createElement('span');
          romajiEl.className = 'vocab-romaji';
          romajiEl.textContent = romaji;
          wordWrap.appendChild(romajiEl);
        }
      }

      const actions = document.createElement('div');
      actions.className = 'vocab-actions';

      const speakBtn = document.createElement('button');
      speakBtn.type = 'button';
      speakBtn.className = 'vocab-icon-btn';
      speakBtn.textContent = '🔊';
      speakBtn.title = '朗读发音';
      speakBtn.addEventListener('click', () => pronounce(item.word));

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'vocab-icon-btn';
      delBtn.textContent = '删除';
      delBtn.addEventListener('click', async () => {
        const res = await sendMessage({ type: 'REMOVE_VOCAB', word: item.word });
        if (Array.isArray(res?.list)) {
          vocabList = res.list;
          renderVocabList();
        }
      });

      actions.appendChild(speakBtn);
      actions.appendChild(delBtn);
      top.appendChild(wordWrap);
      top.appendChild(actions);
      card.appendChild(top);

      if (item.chineseSummary) {
        const cn = document.createElement('div');
        cn.className = 'vocab-cn';
        cn.textContent = item.chineseSummary;
        card.appendChild(cn);
      }

      if (item.context) {
        const ctx = document.createElement('div');
        ctx.className = 'vocab-ctx';
        ctx.textContent = item.context;
        card.appendChild(ctx);
      }

      listEl.appendChild(card);
    }
  }

  function exportVocabCsv() {
    if (!vocabList.length) return;
    const escapeCsv = (val) => `"${String(val || '').replace(/"/g, '""')}"`;
    const rows = [['Word', 'Phonetic', 'Chinese', 'Context']];
    for (const item of vocabList) {
      rows.push([item.word, item.phonetic, item.chineseSummary, item.context]);
    }
    const csv = '\uFEFF' + rows.map((r) => r.map(escapeCsv).join(',')).join('\r\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `youtube-vocab-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function setupTabs() {
    const btns = document.querySelectorAll('.tab-btn');
    const panels = document.querySelectorAll('.tab-panel');
    btns.forEach((btn) => {
      btn.addEventListener('click', () => {
        const target = btn.dataset.tab;
        btns.forEach((b) => b.classList.toggle('active', b === btn));
        panels.forEach((p) => p.classList.toggle('active', p.id === `tab-${target}`));
      });
    });
  }

  async function init() {
    setupTabs();
    settings = await loadSettings();
    bindSettingsUI();
    bindAiKeyUi();

    const vocabRes = await sendMessage({ type: 'GET_VOCAB' });
    vocabList = Array.isArray(vocabRes?.list) ? vocabRes.list : [];
    renderVocabList();

    document.getElementById('vocab-search')?.addEventListener('input', renderVocabList);
    document.getElementById('vocab-export')?.addEventListener('click', exportVocabCsv);

    if (location.hash === '#ai-settings') {
      setTimeout(() => document.getElementById('ai-settings')?.scrollIntoView({ block: 'nearest' }), 60);
    }

    if (chrome?.storage?.onChanged) {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== 'local' || !changes[STORAGE_KEYS.VOCAB]) return;
        vocabList = Array.isArray(changes[STORAGE_KEYS.VOCAB].newValue)
          ? changes[STORAGE_KEYS.VOCAB].newValue
          : [];
        renderVocabList();
      });
    }
  }

  init();
})();
