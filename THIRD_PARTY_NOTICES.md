# Third-party notices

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
