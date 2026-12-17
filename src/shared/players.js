(function (root) {
  'use strict';

  /**
   * Priority 1 (Anime) & Priority 2 (Video Hosting / Streams) player adapters.
   * Each adapter defines detection rules, root container resolution, safe overlay offsets,
   * live/ad/shorts checks, and subtitle layer preservation.
   */
  const PLAYER_ADAPTERS = [
    // --- Priority 1: Anime Players ---
    {
      id: 'kodik',
      name: 'Kodik',
      priority: 1,
      hostPatterns: ['kodik.info', 'kodik.cc', 'aniqit.com', 'kodikplayer.com', 'kodik.biz'],
      rootSelectors: ['.kodik-player', '.player-box', '#player', '.video-player'],
      controlsOffsetTop: 50,
      liveSelectors: [],
      adSelectors: ['.ad-container', '[class*="advert" i]'],
      subtitleSelectors: ['.subtitles', '.vjs-text-track-display'],
      observeVideoStyle: false
    },
    {
      id: 'crunchyroll',
      name: 'Crunchyroll',
      priority: 1,
      hostPatterns: ['crunchyroll.com', 'static.crunchyroll.com'],
      rootSelectors: ['#vilos', '[data-testid="vilos-player"]', '#velocity-player-package', '[class*="vilos" i]'],
      controlsOffsetTop: 18,
      liveSelectors: [],
      adSelectors: ['[data-testid="ad-overlay"]'],
      subtitleSelectors: ['canvas.libassjs-canvas', '.libassjs-canvas-parent', '[data-testid="vilos-subtitles"]', '[class*="subtitle" i]'],
      keepBelowSubtitles: true,
      observeVideoStyle: true
    },
    {
      id: 'aniboom',
      name: 'AniBoom',
      priority: 1,
      hostPatterns: ['aniboom.one'],
      rootSelectors: ['.video-js', '#video', '[class*="player" i]'],
      controlsOffsetTop: 16,
      liveSelectors: ['.vjs-live'],
      adSelectors: [],
      subtitleSelectors: ['.vjs-text-track-display'],
      observeVideoStyle: false
    },
    {
      id: 'sibnet',
      name: 'Sibnet',
      priority: 1,
      hostPatterns: ['video.sibnet.ru', 'sibnet.ru'],
      rootSelectors: ['.video-js', '#video_html5_wrapper', '[class*="player" i]'],
      controlsOffsetTop: 14,
      liveSelectors: ['.vjs-live'],
      adSelectors: [],
      subtitleSelectors: ['.vjs-text-track-display'],
      observeVideoStyle: false
    },
    {
      id: 'playerjs',
      name: 'PlayerJS',
      priority: 1,
      hostPatterns: ['anilibria.tv', 'anilibria.top', 'aniliberty.top', 'animevost.org', 'anidub.tv', 'hdrezka.ag', 'rezka.ag'],
      domDetect: (video) => Boolean(
        video && video.closest && video.closest('pjsdiv, [id*="playerjs" i], .pjs-container, .playerjs')
      ),
      rootSelectors: ['[id*="playerjs" i]', '.pjs-container', '#player', '[id*="player" i]'],
      controlsOffsetTop: 16,
      liveSelectors: ['[class*="pjs-live" i]'],
      adSelectors: ['[class*="pjs-ad" i]'],
      subtitleSelectors: ['[class*="pjs-sub" i]', 'pjsdiv[style*="text-align: center"]'],
      observeVideoStyle: false
    },
    {
      id: 'jwplayer',
      name: 'JW Player',
      priority: 1,
      hostPatterns: ['megacloud.tv', 'megacloud.blog', 'vidcloud.co', 'rapid-cloud.co', 'hianime.to', 'aniwatchtv.to'],
      domDetect: (video) => Boolean(video && video.closest && video.closest('.jwplayer, .jw-wrapper')),
      rootSelectors: ['.jwplayer', '.jw-wrapper'],
      controlsOffsetTop: 16,
      liveSelectors: ['.jw-flag-live'],
      adSelectors: ['.jw-flag-ads'],
      subtitleSelectors: ['.jw-captions'],
      keepBelowSubtitles: true,
      observeVideoStyle: false
    },

    // --- Priority 2: Video Hosting & Streams ---
    {
      id: 'youtube',
      name: 'YouTube',
      priority: 2,
      hostPatterns: ['youtube.com', 'youtube-nocookie.com', 'youtu.be'],
      domDetect: (video) => Boolean(video && video.closest && video.closest('#movie_player, .html5-video-player')),
      rootSelectors: ['#movie_player', '.html5-video-player'],
      controlsOffsetTop: 14,
      controlsOffsetTopFullscreen: 54,
      liveSelectors: ['.ytp-live', '.ytp-time-display.ytp-live', '.ytp-live-badge'],
      adSelectors: ['.ytp-ad-showing', '.ad-showing', '.ytp-ad-player-overlay'],
      miniplayerSelectors: ['.ytp-miniplayer-ui', '.ytp-miniplayer'],
      subtitleSelectors: ['.ytp-caption-window-container'],
      observeVideoStyle: true,
      isShorts: (urlStr, rootEl) => {
        try {
          if (urlStr && new URL(urlStr).pathname.startsWith('/shorts')) return true;
        } catch (_) {}
        if (rootEl && rootEl.closest && rootEl.closest('ytd-reel-video-renderer, #shorts-player, ytd-shorts')) {
          return true;
        }
        return false;
      }
    },
    {
      id: 'vk',
      name: 'VK Video',
      priority: 2,
      hostPatterns: ['vk.com', 'vkvideo.ru', 'vk.ru'],
      domDetect: (video) => Boolean(video && video.closest && video.closest('.videoplayer, [data-testid="video_player"]')),
      rootSelectors: ['.videoplayer', '[data-testid="video_player"]', '[class*="videoplayer" i]'],
      controlsOffsetTop: 48,
      liveSelectors: ['.videoplayer_live', '[class*="videoplayer_live" i]', '[data-live="true"]'],
      adSelectors: ['.videoplayer_ad', '[class*="videoplayer_ad" i]'],
      subtitleSelectors: ['.videoplayer_subtitles'],
      observeVideoStyle: false
    },
    {
      id: 'twitch',
      name: 'Twitch',
      priority: 2,
      hostPatterns: ['twitch.tv', 'player.twitch.tv'],
      domDetect: (video) => Boolean(video && video.closest && video.closest('.video-player__container, [data-a-target="video-player"]')),
      rootSelectors: ['.video-player__container', '.video-player', '[data-a-target="video-player"]'],
      controlsOffsetTop: 48,
      liveSelectors: ['[data-a-target="tw-stat-live"]', '.tw-channel-status-text-indicator'],
      adSelectors: ['[data-a-target="video-ad-label"]'],
      subtitleSelectors: ['[data-a-target="player-captions"]'],
      observeVideoStyle: false,
      isLiveByUrl: (urlStr) => {
        try {
          const u = new URL(urlStr);
          const host = u.hostname.toLowerCase();
          const p = u.pathname.toLowerCase();
          if (host === 'clips.twitch.tv' || p.includes('/videos/') || p.includes('/clip/') || p.includes('/clips/') || p === '/embed') {
            return false;
          }
          if (host === 'player.twitch.tv') {
            return Boolean(u.searchParams.get('channel')) && !u.searchParams.get('video') && !u.searchParams.get('clip');
          }
          // Single-segment live channel fallback applies strictly to main Twitch channel hosts
          if (host !== 'twitch.tv' && host !== 'www.twitch.tv' && host !== 'm.twitch.tv') {
            return false;
          }
          const segs = p.split('/').filter(Boolean);
          return segs.length === 1 && !['directory', 'downloads', 'jobs', 'turbo', 'settings', 'subscriptions', 'inventory', 'wallet', 'embed'].includes(segs[0]);
        } catch (_) {
          return false;
        }
      }
    },
    {
      id: 'rutube',
      name: 'Rutube',
      priority: 2,
      hostPatterns: ['rutube.ru'],
      rootSelectors: ['[class*="video-player" i]', '[class*="raichu" i]', '#rutube-player', '[data-testid="player"]'],
      controlsOffsetTop: 48,
      liveSelectors: ['[class*="live-badge" i]', '[data-testid*="live" i]'],
      adSelectors: ['[class*="ad-overlay" i]', '[data-testid*="ad-label" i]'],
      subtitleSelectors: ['[class*="subtitle" i]'],
      observeVideoStyle: false
    },
    {
      id: 'dzen',
      name: 'Dzen Video',
      priority: 2,
      hostPatterns: ['dzen.ru', 'zen.yandex.ru'],
      rootSelectors: ['[class*="zen-player" i]', '[class*="video-player" i]', '[data-testid*="player" i]'],
      controlsOffsetTop: 48,
      liveSelectors: ['[class*="live-badge" i]', '[data-live="true"]'],
      adSelectors: ['[class*="ad-overlay" i]'],
      subtitleSelectors: ['[class*="subtitle" i]'],
      observeVideoStyle: false
    }
  ];

  const GENERIC_ROOT_SELECTOR = '.html5-video-player, .video-js, .jwplayer, .plyr, .shaka-video-container, [class*="player" i]';

  function hostMatches(hostname, patterns) {
    if (!hostname || !Array.isArray(patterns) || patterns.length === 0) return false;
    const h = hostname.toLowerCase();
    return patterns.some(p => h === p || h.endsWith('.' + p));
  }

  function detectPlayerAdapter(urlStr, video) {
    let hostname = '';
    try {
      hostname = urlStr ? new URL(urlStr).hostname.toLowerCase() : '';
    } catch (_) {}

    // 1. Hostname match first
    for (const adapter of PLAYER_ADAPTERS) {
      if (hostMatches(hostname, adapter.hostPatterns)) {
        return adapter;
      }
    }

    // 2. DOM signature match (catches embedded players / mirrors)
    if (video) {
      for (const adapter of PLAYER_ADAPTERS) {
        if (typeof adapter.domDetect === 'function') {
          try {
            if (adapter.domDetect(video)) return adapter;
          } catch (_) {}
        }
      }
    }

    return null;
  }

  function resolvePlayerRoot(video, adapter) {
    if (!video) return null;
    if (adapter && Array.isArray(adapter.rootSelectors)) {
      for (const sel of adapter.rootSelectors) {
        try {
          const found = video.closest(sel);
          if (found) return found;
        } catch (_) {}
      }
    }
    try {
      const generic = video.closest(GENERIC_ROOT_SELECTOR);
      if (generic) return generic;
    } catch (_) {}
    return video.parentElement;
  }

  function hasVisibleSelector(rootEl, selectors) {
    if (!rootEl || !Array.isArray(selectors) || selectors.length === 0) return false;
    for (const sel of selectors) {
      try {
        if (rootEl.matches && rootEl.matches(sel)) return true;
        if (rootEl.querySelectorAll) {
          const matches = rootEl.querySelectorAll(sel);
          for (let i = 0; i < matches.length; i++) {
            const el = matches[i];
            if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
              const st = window.getComputedStyle(el);
              const r = el.getBoundingClientRect ? el.getBoundingClientRect() : { width: 1, height: 1 };
              if (st.display !== 'none' && st.visibility !== 'hidden' && r.width > 0 && r.height > 0) {
                return true;
              }
            } else {
              return true;
            }
          }
        }
      } catch (_) {}
    }
    return false;
  }

  function isAdapterLive(adapter, urlStr, rootEl, video) {
    if (!adapter) return false;
    if (hasVisibleSelector(rootEl, adapter.liveSelectors)) return true;
    if (typeof adapter.isLiveByUrl === 'function') {
      try {
        if (adapter.isLiveByUrl(urlStr, rootEl, video)) return true;
      } catch (_) {}
    }
    return false;
  }

  function isAdapterAd(adapter, rootEl) {
    if (!adapter || !rootEl) return false;
    return hasVisibleSelector(rootEl, adapter.adSelectors);
  }

  function isAdapterShorts(adapter, urlStr, rootEl) {
    if (!adapter || typeof adapter.isShorts !== 'function') return false;
    try {
      return Boolean(adapter.isShorts(urlStr, rootEl));
    } catch (_) {
      return false;
    }
  }

  function computeControlsTopOffset(adapter, rootEl, isFullscreen) {
    if (!adapter) return 12;
    if (adapter.id === 'youtube') {
      if (isFullscreen) return adapter.controlsOffsetTopFullscreen || 54;
      if (rootEl && rootEl.querySelector) {
        try {
          const topBtns = rootEl.querySelector('.ytp-chrome-top-buttons');
          if (topBtns) {
            const r = topBtns.getBoundingClientRect();
            const st = window.getComputedStyle(topBtns);
            if (st.display !== 'none' && st.visibility !== 'hidden' && r.width > 20 && r.height > 10) {
              return 52;
            }
          }
        } catch (_) {}
      }
      return adapter.controlsOffsetTop || 14;
    }
    return adapter.controlsOffsetTop || 12;
  }

  const api = {
    PLAYER_ADAPTERS,
    detectPlayerAdapter,
    resolvePlayerRoot,
    isAdapterLive,
    isAdapterAd,
    isAdapterShorts,
    computeControlsTopOffset
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    root.AniPurePlayers = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : window);
