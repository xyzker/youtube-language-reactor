# YouTube Language Reactor（英语 / 日语 / 韩语 → 中文）

A Manifest V3 Chrome Extension inspired by **Language Reactor** for learning English, **Japanese**, or **Korean** on YouTube. Chinese translations, meanings, and example sentences are always Simplified Chinese.

## Features

- **Automatic language detection**: English → 中文, 日本語 → 中文, and 한국어 → 中文 are detected automatically from each video's caption tracks, with no sidebar language switch. The detected language decides which YouTube caption track is loaded, how subtitle text is split into words, and which dictionary is used. A manual override (英语 / 日语 / 韩语) is still available in the popup if needed.
- **Interactive Original Subtitles on YouTube**:
  - Automatically loads subtitles in the selected language (`json3` / `vtt` / `xml` timedtext interception, direct track fetch, and live DOM fallback) across normal, theater, and fullscreen modes.
  - Neighbouring caption fragments are merged into lines roughly three-fifths of the player width, so subtitles read as sentences instead of two-word stubs; one/two-word fragments are absorbed into their neighbours. Japanese lines stop at `。`, ignore spaces when joining, and are measured in characters; Korean lines keep their spaces but use their own character budget.
  - Works seamlessly across YouTube SPA navigation (`yt-navigate-finish`).
- **Hover / Click Word Dictionary & Pronunciation**:
  - **Hover** (~135ms intent) or **Click** any word in the video subtitle overlay or transcript sidebar.
  - **English**: US/UK IPA, complete Chinese explanations (词性与完整中文释义), contraction/lemma hints, and bilingual example sentences.
  - **Japanese**: words are cut with `Intl.Segmenter` and conjugated tails are re-joined (`食べました`, `使っています`, `帰らなければ`), then de-inflected to the dictionary form (`原形: 食べる`) so the Chinese explanation, kana reading with romaji (`たべる · taberu`), part of speech and bilingual examples come from a real dictionary entry. Particles and polite/auxiliary forms (`は`, `を`, `です`, `した`, `ない`…) are answered from a built-in grammar glossary, because a dictionary only has homographs for them (は → 刃, と → 戸).
  - **Korean**: words are split with `Intl.Segmenter('ko')`; conjugated verbs/adjectives are de-inflected (`먹었어요 → 먹다`, `추워요 → 춥다`, `배웠어요 → 배우다`) and trailing particles are stripped (`학교에 → 학교`) so the Chinese explanation, part of speech, lemma (`原形: 학교`) and bilingual examples come from a real dictionary entry. Common particles and function words (`은/는`, `이/가`, `을/를`, `있다`, `하다`, `이다`…) are answered from a built-in grammar glossary, because a dictionary only has unrelated homographs for them.
  - **Pronounces the word** using real dictionary audio via an MV3 Offscreen player (with `window.speechSynthesis` TTS automatic fallback; Japanese uses `ja-JP` voices and Youdao's Japanese voice endpoint; Korean uses `ko-KR` voices and Youdao's Korean voice endpoint).
  - **Auto-pause**: Optionally pauses the video while inspecting a word on hover and resumes when you move away; clicking pins the card open.
- **Phrase Selection Lookup** (multi-word selection):
  - **Drag-select multiple words** in the subtitle overlay or transcript sidebar.
  - **Word snapping**: if a drag starts or ends in the middle of a word, the selection automatically expands to the whole word — no need to line up the drag with the exact letters. Japanese and Korean selections are snapped to segmenter/word boundaries.
  - Automatically looks up the **Chinese translation of the phrase**, shows bilingual examples when available, and **speaks the phrase** (dictionary audio with TTS fallback).
  - The phrase card behaves like the word hover card: it stays while the pointer is on the selected phrase and **closes by itself (with the selection highlight) as soon as the pointer moves away**; `Esc` or a click elsewhere also closes it.
  - Press `R` to save the phrase to your vocabulary book, or click the speaker button to replay it.
  - The subtitle overlay can still be repositioned by dragging its `⋮⋮ 拖动` handle.
- **Side Transcript Panel**:
  - Time-synced scrollable transcript of the selected language next to the video.
  - Click any timestamp to jump there, search keywords, switch subtitle tracks, or toggle bilingual Chinese line translation.
- **AI Subtitles for videos without captions (Gemini)**:
  - When a public English, Japanese, or Korean video has no usable YouTube captions, the transcript panel offers **用 AI 生成字幕**.
  - Uses your own free Gemini API key, entered in the popup under **AI 字幕（Gemini）**; only the public YouTube link is sent to Google Gemini.
  - Generates the whole video in 5-minute parts starting from the playing position, showing the first lines as soon as the first part returns; later parts arrive in the background and are saved locally (`chrome.storage.local`, newest 100 videos), so reopening the video asks Gemini nothing and an unfinished track resumes by itself.
  - The AI track works like any other subtitle track (transcript, overlay, translation, word lookup, saved words) and appears as **AI 字幕（Gemini）** in the track selector alongside YouTube tracks. Only videos spoken/sung in English, Japanese, or Korean are supported; other languages get a clear message.
- **Vocabulary Book & Export**:
  - Bookmark words (`☆ / ★` or press `R` while viewing a definition) right from the popup card and export saved words as CSV (with UTF-8 BOM for Excel/Anki).
  - Saved words are underlined in the subtitle overlay and transcript. Saved **phrases** get one continuous underline across all of their words (spaces, punctuation, and line wraps included).
- **Shortcuts**:
  - `A`: Previous subtitle cue
  - `S`: Repeat current subtitle cue
  - `D`: Next subtitle cue
  - `T` (fullscreen): Toggle the right subtitle panel without leaving fullscreen
  - `R`: Add/remove the current word or selected phrase in the vocabulary book (when the dictionary card is open)
  - `Esc`: Close dictionary card
- **Ad & Sponsor Skipping** (both on by default, toggle in the popup):
  - **Video ads** still load and play. While the player shows an ad, the page video is muted and played at 4x, overlay banner ads are closed, and YouTube's own Skip button is clicked once it has been visible for 100 ms (the same approach as dual-sub-replay's Android app: `AD_PLAYBACK_RATE = 4` and a press of the shown Skip button). YouTube's handler checks `event.isTrusted`, so the MAIN-world bridge (`src/injected/page-bridge.js`) wraps the Skip button's click listener and marks the button with `data-ytlr-trusted-click`; only wrapped buttons are clicked. A Chrome extension cannot send the OS-level touch dual-sub-replay's Android app uses, so the listener wrapper is the browser equivalent here. The original sound and speed are restored afterward, and no ad request is blocked or player reply edited.
  - **Sponsor segments** listed in SponsorBlock's `sponsor` category are jumped over automatically, with a short note on the player. A segment recorded for a different cut (duration differs by more than 3 s) is ignored, and a sponsor part you deliberately seek into is kept for that video.

## Ad skipping notes

- This extension does not block ad network requests or edit YouTube player replies. It rides out ads silently at 4x and presses YouTube's own Skip button, following dual-sub-replay, so it avoids the network/reply tampering that triggers YouTube's anti-adblock checks. Ads still count as shown to YouTube; the feature is for personal, educational use.
- The ad's progress is never jumped: only the playback rate is raised to 4x (the speed dual-sub-replay uses without being blocked), and the Skip button is clicked only after the MAIN-world bridge wrapped its click listener (marked with `data-ytlr-trusted-click`), so YouTube's handler sees a trusted event. An unwrapped button is left alone because a plain scripted click (`isTrusted === false`) is reported by the player as an ad-blocker abnormality. The wrapper is a page-world monkey-patch, not a browser-trusted input event, so it can break when YouTube changes its player code; dual-sub-replay's Android app sends a real touch instead, which a Chrome extension cannot do. If you want no ad processing at all, turn **跳过视频广告** off in the popup; the current ad's sound and speed return at once. If YouTube resets the playback rate mid-ad, a `ratechange` listener and the 400 ms tick set it back to 4x.
- If a mid-roll ad plays at normal speed with the extension enabled, check that **跳过视频广告** is on in the popup, then reload the extension on `chrome://extensions` and refresh the YouTube tab (content scripts are not swapped into an already-open tab).
- YouTube renames player classes periodically. The ad-state, skip-button, ad-UI, and banner-close selectors live in `src/content/ad-skip.js`; the skip-button selector list wrapped in `src/injected/page-bridge.js` must stay in sync with it.
- Ads that YouTube stitches into the main video stream without the player's `ad-showing` state may not be detected; blocking ad requests is out of scope (see above).
- SponsorBlock is queried with only the first 4 hex characters of the SHA-256 of the video ID, so the server does not learn which video is watched. Results stay in the service worker's memory and are never written to storage. See `THIRD_PARTY_NOTICES.md` for attribution.

## Installation (Chrome Developer Mode)

1. Open Google Chrome and navigate to `chrome://extensions/`.
2. Enable **Developer mode** (top-right toggle).
3. Click **Load unpacked** and select this folder:
   `D:\project\youtube-language-reactor`
4. Open any YouTube video with English, Japanese, or Korean subtitles (e.g., `https://www.youtube.com/watch?v=...`).
5. The extension detects English, Japanese, or Korean subtitles automatically for each video (the sidebar title shows the detected language, e.g. `Language Reactor · 日→中`, `韩→中`). If needed, you can force a language with **学习语言** in the popup; changes apply immediately without a page reload.
6. Optional: for videos with no captions, paste a free Gemini API key from [Google AI Studio](https://aistudio.google.com/apikey) into the popup's **AI 字幕（Gemini）** field, then click **用 AI 生成字幕** in the transcript panel.

## AI subtitles (Gemini) notes

- The feature is intentionally offered only when no usable English/Japanese/Korean caption track is found (or when a saved AI track exists for the video), so YouTube's own captions are always preferred. You can still switch between the saved AI track and YouTube tracks in the track selector.
- Requests go only to `https://generativelanguage.googleapis.com/v1beta/models/<model>:generateContent` with the `x-goog-api-key` header. The body follows Gemini's video-understanding format: `file_data.file_uri` = `https://www.youtube.com/watch?v=<videoId>`, `video_metadata` offsets per 5-minute part, `fps: 0.2`, `mediaResolution: MEDIA_RESOLUTION_LOW`, and a JSON response schema of `{ language, lines: [{ start, end, text }] }`.
- Models are tried in turn: `gemini-flash-lite-latest`, then `gemini-flash-latest`. A busy/unknown/limited model hands the part to the next one; an invalid key, unavailable video (private/paid/age-restricted) or unsupported language stops with its own message. Parts are asked sequentially, with at most one request in flight.
- The prompt asks for original-language subtitles (songs/lyrics included), not translations. Videos mainly spoken in another language should return an empty list with that language's code and are reported as unsupported. `language` must be `en`, `ja`, or `ko`, and lines for languages with their own writing system are checked against that script before they are used (Korean lines are checked for Hangul/Hanja).
- The Gemini API key is stored unencrypted in `chrome.storage.local` on this machine only, is never included in exports, and is sent only to `generativelanguage.googleapis.com`. Clearing the key in the popup removes it. A key's free quota and availability are controlled by Google.
- "Free" refers to Google AI Studio's free tier; limits and model availability may change. This extension is not affiliated with Google.
- AI-made tracks are plain cues without word timings; word lookup/pronunciation and line translation work on the generated text exactly as on YouTube captions.

## Japanese mode notes

- Japanese YouTube videos usually expose one `ja` track (often auto-generated `asr`) plus many auto-translated tracks. The bridge loads the original `ja` track first and only falls back to another track when none exists.
- Word boundaries come from `Intl.Segmenter('ja')`. ICU cannot inflect, so a verb such as `食べました` arrives as several pieces; `src/shared/ja-lang.js` re-joins them whenever the joined form de-inflects to a dictionary form, then looks the word up by that form.
- Lookup order: Youdao 日汉 dictionary (`jc`, with POS + bilingual examples) → Youdao `suggest` headwords (covers gaps such as 行く / 寝る / 座る, and adds a kana reading) → Youdao for the de-inflected candidates → Google `ja→zh-CN` as a last resort. Results are cached in `chrome.storage.local`, keyed per language.
- Line translations use Google `ja→zh-CN` with MyMemory as a fallback; nothing is uploaded except the single subtitle line being translated.
- Readings (かな) are shown where English mode shows IPA, with Hepburn-style romaji displayed next to the kana reading (e.g. `たべる` → `taberu`) in the word card and the saved-word list. The 美/英 accent switch is disabled for Japanese because pronunciation is always `ja-JP`.

## Korean mode notes

- Korean YouTube videos usually expose one `ko` track (often auto-generated `asr`) plus many auto-translated tracks. The bridge loads the original `ko` track first; in automatic mode a video without a `ko` track falls back to the other supported languages.
- Word boundaries come from `Intl.Segmenter('ko')`. Korean spaces separate eojeols, but particles and verb endings stay attached to the word, so `src/shared/ko-lang.js` decomposes Hangul syllables to strip particles (`학교에 → 학교`) and de-inflect common conjugations and irregulars (`먹었어요 → 먹다`, `추워요 → 춥다`, `몰라요 → 모르다`, `배웠어요 → 배우다`).
- Lookup order: Youdao 韩汉 dictionary (`kc`, with Chinese POS, meanings and bilingual examples) → Youdao `suggest` headwords (covers dictionary gaps) → Google `ko→zh-CN` with MyMemory as a fallback. Glossary entries for particles and common function words (`은/는`, `이/가`, `있다`, `하다`, `이다`…) are shown before any online lookup. Results are cached in `chrome.storage.local`, keyed per language.
- Line translations use Google `ko→zh-CN` with MyMemory as a fallback; nothing is uploaded except the single subtitle line being translated.
- Korean has no reading line; the 美/英 accent switch is disabled for Korean because pronunciation is always `ko-KR` (Youdao Korean voice with TTS fallback).

## Project Structure

- `manifest.json` — Chrome Extension Manifest V3 configuration
- `src/injected/page-bridge.js` — `MAIN` world YouTube `/api/timedtext` & player caption track bridge (picks the track for the selected language); also wraps Skip-button click listeners so YouTube's own handler accepts the ad-skip click
- `src/shared/ai-subtitles.js` — AI subtitle part scheduling/merging helpers and user-facing problem messages (content script)
- `src/background/ai-subtitles.js` — Gemini video-understanding request builder, reply/time parser and model fallback (ES module)
- `src/content/tokenizer.js` — Language-aware tokenizer (English words/contractions, Japanese and Korean segmenter words) plus phrase helpers
- `src/shared/ja-lang.js` — Japanese word segmentation (`Intl.Segmenter` + conjugated-tail joining), conjugation stripping (`食べました → 食べる`) and kana → romaji conversion
- `src/shared/ko-lang.js` — Korean word segmentation (`Intl.Segmenter('ko')`), particle stripping (`학교에 → 학교`), Hangul-syllable de-inflection (`먹었어요 → 먹다`) and the Korean grammar glossary
- `src/content/cue-group.js` — Merges short caption fragments into subtitle lines ~3/5 of the player width (sentence-aware, skips long pauses, absorbs 1-2 word orphans; Japanese joins without spaces and breaks at `。`; Korean keeps spaces)
- `src/content/main.js` — Subtitle overlay, dictionary card, pronunciation trigger, transcript sidebar, and AI subtitle flow/card
- `src/content/ad-skip.js` — Video ad mute/4x/Skip-click and SponsorBlock sponsor-segment skipping
- `src/content/styles.css` — Dark-themed overlay, tooltip, sidebar, and skip-note styling
- `src/background/background.js` — Extension service worker, vocabulary storage, Gemini API key and AI subtitle cache/messages
- `src/background/sponsor-service.js` — Privacy-preserving SponsorBlock API client and in-memory cache
- `src/background/dictionary-service.js` — Multi-source lookups: English→Chinese (Youdao EC, Google, dictionaryapi.dev, offline core dict), Japanese→Chinese (Youdao 日汉 `jc`, Youdao suggest headwords, Google `ja→zh-CN`) and Korean→Chinese (Youdao 韩汉 `kc`, Youdao suggest headwords, Google `ko→zh-CN`), plus phonetics/readings and caching
- `src/background/lemmatizer.js` — English inflection & contraction normalization
- `src/background/mini-dict.js` — Offline core English-Chinese dictionary with IPA
- `src/offscreen/offscreen.html`, `src/offscreen/offscreen.js` — MV3 Offscreen audio playback
- `src/popup/popup.html`, `src/popup/popup.css`, `src/popup/popup.js` — Settings (including the Gemini API key field) & vocabulary manager
- `src/shared/settings.js` — Shared default configuration & storage helpers
