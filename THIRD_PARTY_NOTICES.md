# Third-party notices

## Dictionary & translation data sources

Word meanings, readings, pronunciation audio and example sentences are fetched on
demand from third-party public endpoints; only the hovered word or the single
subtitle line being translated is sent.

- 有道词典 / Youdao (`dict.youdao.com`): English-Chinese (`ec`),
  Japanese-Chinese (`jc`) and Korean-Chinese (`kc`) dictionary entries, the
  `suggest` headword index, and word pronunciation audio. Dictionary content
  © 网易有道.
- Google Translate (`translate.googleapis.com`, unofficial `gtx` endpoint) is
  used as a translation fallback and for bilingual subtitle line translation.
- MyMemory (`api.mymemory.translated.net`) is a secondary translation fallback.
- Free Dictionary API (`api.dictionaryapi.dev`) supplies English phonetics and
example sentences.

None of this content is redistributed with the extension; results are cached in
`chrome.storage.local` on the user's machine only.

## AI subtitles (Google Gemini)

The optional AI subtitle feature sends only the public YouTube watch URL and
the requested 5-minute time range to Google's Gemini API
(`generativelanguage.googleapis.com`) using the user's own API key. Gemini
returns generated subtitle lines, which are cached locally in
`chrome.storage.local`. No audio or video is downloaded or stored by this
extension. Use of Gemini is subject to Google's terms and the free-tier limits
of the user's Google AI Studio account; this project is not affiliated with
Google. The prompt structure and chunking approach were adapted from the
author's other project, `dual-sub-replay`.

## SponsorBlock

Sponsor segment data is provided by the SponsorBlock community database
(<https://sponsor.ajay.app>), © SponsorBlock contributors, licensed under the
[Creative Commons Attribution-NonCommercial-ShareAlike 4.0 International License](https://creativecommons.org/licenses/by-nc-sa/4.0/).

This extension queries the public API on demand for the `sponsor` category of
the video being watched and skips the returned segments locally. It does not
modify the data, submit segments, or vote. No SponsorBlock data is stored
persistently.

## Trusted-click listener wrapper

The technique of wrapping the YouTube Skip button's click listener in the page
world so its handler sees `event.isTrusted === true` is adapted from
[squgeim/yt-ad-autoskipper](https://github.com/squgeim/yt-ad-autoskipper)
(MIT). The implementation here is independent and limited to the ad-skip
buttons listed in `src/injected/page-bridge.js`.
