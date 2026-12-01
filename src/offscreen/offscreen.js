(function () {
  'use strict';

  let currentAudio = null;
  let activePlayId = 0;

  function stopCurrent() {
    if (currentAudio) {
      try {
        currentAudio.pause();
        currentAudio.src = '';
      } catch (_e) {}
      currentAudio = null;
    }
  }

  function tryPlayUrl(url, rate, playId) {
    return new Promise((resolve) => {
      if (!url || playId !== activePlayId) {
        resolve(false);
        return;
      }

      const audio = new Audio();
      audio.preload = 'auto';
      audio.playbackRate = Math.min(2.0, Math.max(0.5, Number(rate) || 1.0));
      currentAudio = audio;

      let settled = false;
      const finish = (ok) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (!ok && currentAudio === audio) {
          try {
            audio.pause();
            audio.src = '';
          } catch (_e) {}
          currentAudio = null;
        }
        resolve(ok);
      };

      const timer = setTimeout(() => finish(false), 2500);

      audio.addEventListener(
        'error',
        () => finish(false),
        { once: true }
      );

      audio.addEventListener(
        'ended',
        () => {
          if (currentAudio === audio) {
            currentAudio = null;
          }
        },
        { once: true }
      );

      audio.src = url;
      const playPromise = audio.play();
      if (playPromise && typeof playPromise.then === 'function') {
        playPromise
          .then(() => {
            if (playId !== activePlayId) {
              finish(false);
            } else {
              finish(true);
            }
          })
          .catch(() => finish(false));
      } else {
        finish(true);
      }
    });
  }

  async function playWithFallback(urls, rate) {
    activePlayId += 1;
    const playId = activePlayId;
    stopCurrent();

    for (const url of urls) {
      if (playId !== activePlayId) return false;
      const ok = await tryPlayUrl(url, rate, playId);
      if (ok) return true;
    }
    return false;
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || msg.target !== 'offscreen') return false;

    if (msg.type === 'PLAY_AUDIO') {
      const urls = Array.isArray(msg.urls) ? msg.urls.filter(Boolean) : [];
      playWithFallback(urls, msg.rate)
        .then((ok) => sendResponse({ ok }))
        .catch(() => sendResponse({ ok: false }));
      return true;
    }

    if (msg.type === 'STOP_AUDIO') {
      activePlayId += 1;
      stopCurrent();
      sendResponse({ ok: true });
      return false;
    }

    return false;
  });
})();
