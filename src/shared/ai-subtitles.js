(function (global) {
  'use strict';

  // AI subtitles (Gemini) helpers shared by the content script. The same
  // part/merge rules as dual-sub-replay's data/AiSubtitles.kt keep each
  // 5-minute part aligned to the whole video's timeline.
  const PART_MS = 5 * 60 * 1000;
  const MAX_UNKNOWN_LENGTH_MS = 12 * 60 * 60 * 1000;
  const DUPLICATE_OVERLAP_MS = 1000;
  const AI_TRACK_VALUE = '__ai__';
  const KEY_STORAGE_KEY = 'ytlr_gemini_api_key';

  // The extension only teaches English, Japanese and Korean, so only those
  // spoken languages can be turned into a usable original caption track.
  function normalizeLang(language) {
    const base = String(language || '')
      .trim()
      .toLowerCase()
      .split(/[-_]/)[0];
    if (base === 'en' || base === 'eng' || base === 'english') return 'en';
    if (base === 'ko' || base === 'kor' || base === 'korean' || base === '한국어') return 'ko';
    if (base === 'ja' || base === 'jp' || base === 'jpn' || base === 'japanese' || base === '日本語') return 'ja';
    return '';
  }

  function languageLabel(lang) {
    if (lang === 'ja') return '日语';
    if (lang === 'ko') return '韩语';
    if (lang === 'en') return '英语';
    return String(lang || '');
  }

  function partStart(positionMs) {
    const ms = Number(positionMs);
    const safe = Number.isFinite(ms) ? ms : 0;
    return Math.floor(Math.max(0, safe) / PART_MS) * PART_MS;
  }

  /**
   * The next part to ask for, starting at firstStartMs (the playing part) and
   * wrapping to the beginning; null when every part is done. Mirrors
   * nextAiSubtitlePart in dual-sub-replay's AiSubtitles.kt.
   */
  function nextPart(firstStartMs, done, endMs) {
    const doneSet = done instanceof Set ? done : new Set(done || []);
    const first = Math.max(0, Number(firstStartMs) || 0);
    const end = endMs != null && Number.isFinite(Number(endMs)) && Number(endMs) >= 0 ? Number(endMs) : null;
    const forwardLimit = end == null ? first + MAX_UNKNOWN_LENGTH_MS : end;
    let start = first;
    while (start < forwardLimit) {
      if (!doneSet.has(start)) return start;
      start += PART_MS;
    }
    start = 0;
    while (start < first && (end == null || start < end)) {
      if (!doneSet.has(start)) return start;
      start += PART_MS;
    }
    return null;
  }

  /**
   * All cue parts in time order, dropping a line written twice where two
   * parts overlap (the next part starts before the previous one ends).
   */
  function mergeCues(track) {
    const parts = track && track.parts && typeof track.parts === 'object' ? Object.values(track.parts) : [];
    const all = [];
    for (const cues of parts) {
      if (!Array.isArray(cues)) continue;
      for (const cue of cues) {
        if (!cue || typeof cue !== 'object') continue;
        const startMs = Number(cue.startMs);
        const endMs = Number(cue.endMs);
        const text = String(cue.text == null ? '' : cue.text)
          .replace(/\s+/g, ' ')
          .trim();
        if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs || !text) continue;
        all.push({ startMs: Math.max(0, startMs), endMs, text });
      }
    }
    all.sort((a, b) => a.startMs - b.startMs);
    const kept = [];
    for (const cue of all) {
      const previous = kept[kept.length - 1];
      if (previous && cue.startMs < previous.endMs - DUPLICATE_OVERLAP_MS) continue;
      kept.push(cue);
    }
    return kept;
  }

  function problemMessage(problem, detail) {
    const lang = String(detail || '');
    switch (problem) {
      case 'NO_KEY':
        return '还没有配置 Gemini API Key。请在插件弹窗的「AI 字幕（Gemini）」里填写免费 Key。';
      case 'INVALID_KEY':
        return 'Gemini API Key 无效或已失效，请在插件弹窗里重新填写。';
      case 'VIDEO_UNAVAILABLE':
        return 'Gemini 无法读取这个视频（可能是私密、付费、年龄限制或已不可用）。此功能只支持公开视频。';
      case 'LIMIT':
        return 'Gemini 免费额度暂时用完了或请求过于频繁，请稍后再试。';
      case 'BUSY':
        return 'Gemini 暂时繁忙，请稍后重试。';
      case 'NETWORK':
        return '连接 Gemini 失败，请检查网络后重试。';
      case 'REFUSED':
        return 'Gemini 拒绝为这个视频生成字幕，请稍后重试或换一个视频。';
      case 'NO_SPEECH':
        return 'Gemini 没有在这个视频里识别到可转写的语音或歌词。';
      case 'UNSUPPORTED_LANG':
        return `Gemini 识别到的语言是「${lang || '未知'}」，当前插件只支持英语、日语或韩语的视频。`;
      case 'LANG_MISMATCH':
        return `AI 识别到视频语言是${languageLabel(lang) || lang}，与弹窗里选择的学习语言不一致。把「学习语言」改成「自动检测」或对应语言后重试。`;
      case 'FAILED':
      default:
        return 'AI 字幕生成失败，请重试。';
    }
  }

  global.YTLR_AI = Object.freeze({
    PART_MS,
    MAX_UNKNOWN_LENGTH_MS,
    DUPLICATE_OVERLAP_MS,
    AI_TRACK_VALUE,
    KEY_STORAGE_KEY,
    normalizeLang,
    languageLabel,
    partStart,
    nextPart,
    mergeCues,
    problemMessage
  });
})(typeof globalThis !== 'undefined' ? globalThis : window);
