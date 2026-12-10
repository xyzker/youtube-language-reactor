# YouTube Language Reactor (EN → 中文)

A Manifest V3 Chrome Extension inspired by **Language Reactor** for learning English on YouTube.

## Features

- **Interactive English Subtitles on YouTube**:
  - Automatically loads English subtitles (`json3` / `vtt` / `xml` timedtext interception, direct track fetch, and live DOM fallback) across normal, theater, and fullscreen modes.
  - Neighbouring caption fragments are merged into lines roughly three-fifths of the player width, so subtitles read as sentences instead of two-word stubs; one/two-word fragments are absorbed into their neighbours.
  - Works seamlessly across YouTube SPA navigation (`yt-navigate-finish`).
- **Hover / Click Word Dictionary & Pronunciation**:
  - **Hover** (~135ms intent) or **Click** any word in the video subtitle overlay or transcript sidebar.
  - Displays **US/UK IPA pronunciation**, **complete Chinese explanations (词性与完整中文释义)**, contraction/lemma hints, and **bilingual example sentences (双语例句)**.
  - **Pronounces the word** using real recorded dictionary audio via an MV3 Offscreen player (with `window.speechSynthesis` TTS automatic fallback).
  - **Auto-pause**: Optionally pauses the video while inspecting a word on hover and resumes when you move away; clicking pins the card open.
- **Phrase Selection Lookup** (multi-word selection):
  - **Drag-select multiple words** in the subtitle overlay or transcript sidebar.
  - **Word snapping**: if a drag starts or ends in the middle of a word, the selection automatically expands to the whole word — no need to line up the drag with the exact letters.
  - Automatically looks up the **Chinese translation of the phrase**, shows bilingual examples when available, and **speaks the phrase** (dictionary audio with TTS fallback).
  - The phrase card behaves like the word hover card: it stays while the pointer is on the selected phrase and **closes by itself (with the selection highlight) as soon as the pointer moves away**; `Esc` or a click elsewhere also closes it.
  - Press `R` to save the phrase to your vocabulary book, or click the speaker button to replay it.
  - The subtitle overlay can still be repositioned by dragging its `⋮⋮ 拖动` handle.
- **Side Transcript Panel**:
  - Time-synced scrollable English transcript next to the video.
  - Click any timestamp to jump there, search keywords, switch English subtitle tracks, or toggle bilingual Chinese line translation.
- **Vocabulary Book & Export**:
  - Bookmark words (`☆ / ★` or press `R` while viewing a definition) right from the popup card and export saved words as CSV (with UTF-8 BOM for Excel/Anki).
  - Saved words are underlined in the subtitle overlay and transcript. Saved **phrases** get one continuous underline across all of their words (spaces, punctuation, and line wraps included).
- **Shortcuts**:
  - `A`: Previous subtitle cue
  - `S`: Repeat current subtitle cue
  - `D`: Next subtitle cue
  - `R`: Add/remove the current word or selected phrase in the vocabulary book (when the dictionary card is open)
  - `Esc`: Close dictionary card
- **Ad & Sponsor Skipping** (both on by default, toggle in the popup):
  - **Video ads** are muted and played at 16x (Chrome's cap), then fast-forwarded to their end as soon as YouTube's Skip button becomes visible; the jump is retried for as long as the ad is still showing (mid-roll ads can still be buffering when the button first appears). Unskippable ads fall back to a short timer, and overlay banner ads are closed. Ads are detected by the player's ad state and, as a fallback, by visible ad-only player UI. The video's original sound and speed are restored afterward. YouTube's Skip button is deliberately not clicked — its handler checks `event.isTrusted` and reports scripted clicks as an abnormality — and no ad request is blocked.
  - **Sponsor segments** listed in SponsorBlock's `sponsor` category are jumped over automatically, with a short note on the player. A segment recorded for a different cut (duration differs by more than 3 s) is ignored, and a sponsor part you deliberately seek into is kept for that video.

## Ad skipping notes

- This extension does not block ad network requests or edit YouTube player replies. It rides out ads silently at 16x and jumps to their end, so it avoids the network/reply tampering that triggers YouTube's anti-adblock checks. Ads still count as shown to YouTube; the feature is for personal, educational use.
- The end jump starts when the Skip button appears, but the button is never clicked. If YouTube resets the playback rate mid-ad, a `ratechange` listener and the 400 ms tick set it back. If the ad player ignores an early seek, the jump is retried every 500 ms until the ad ends.
- If a mid-roll ad plays at normal speed with the extension enabled, check that **跳过视频广告** is on in the popup, then reload the extension on `chrome://extensions` and refresh the YouTube tab (content scripts are not swapped into an already-open tab).
- YouTube renames player classes periodically. The ad-state, skip-button, and banner-close selectors live in `src/content/ad-skip.js`.
- Ads that YouTube stitches into the main video stream without the player's `ad-showing` state may not be detected; blocking ad requests is out of scope (see above).
- SponsorBlock is queried with only the first 4 hex characters of the SHA-256 of the video ID, so the server does not learn which video is watched. Results stay in the service worker's memory and are never written to storage. See `THIRD_PARTY_NOTICES.md` for attribution.

## Installation (Chrome Developer Mode)

1. Open Google Chrome and navigate to `chrome://extensions/`.
2. Enable **Developer mode** (top-right toggle).
3. Click **Load unpacked** and select this folder:
   `D:\project\youtube-language-reactor`
4. Open any YouTube video with English subtitles (e.g., `https://www.youtube.com/watch?v=...`).

## Project Structure

- `manifest.json` — Chrome Extension Manifest V3 configuration
- `src/injected/page-bridge.js` — `MAIN` world YouTube `/api/timedtext` & player caption track bridge
- `src/content/tokenizer.js` — English word/contraction/hyphenation tokenizer
- `src/content/cue-group.js` — Merges short caption fragments into subtitle lines ~3/5 of the player width (sentence-aware, skips long pauses, absorbs 1-2 word orphans)
- `src/content/main.js` — Subtitle overlay, dictionary card, pronunciation trigger, and transcript sidebar
- `src/content/ad-skip.js` — Video ad mute/fast-forward and SponsorBlock sponsor-segment skipping
- `src/content/styles.css` — Dark-themed overlay, tooltip, sidebar, and skip-note styling
- `src/background/background.js` — Extension service worker & vocabulary storage
- `src/background/sponsor-service.js` — Privacy-preserving SponsorBlock API client and in-memory cache
- `src/background/dictionary-service.js` — Multi-source English→Chinese lookup, phonetics, and caching
- `src/background/lemmatizer.js` — Inflection & contraction normalization
- `src/background/mini-dict.js` — Offline core English-Chinese dictionary with IPA
- `src/offscreen/offscreen.html`, `src/offscreen/offscreen.js` — MV3 Offscreen audio playback
- `src/popup/popup.html`, `src/popup/popup.css`, `src/popup/popup.js` — Settings & vocabulary manager
- `src/shared/settings.js` — Shared default configuration & storage helpers
