(function () {
  'use strict';

  const Config = window.AniPureConfig || window.LumaScaleConfig;
  const I18n = window.AniPureI18n || window.LumaScaleI18n;
  const Players = window.AniPurePlayers || null;
  const PipelineClass = window.WebGLVideoPipeline;
  if (!Config || !PipelineClass) return;

  let currentSettings = Config.mergeSettings(null);
  const attachedVideos = new Map(); // video -> controller
  const pendingVideos = new WeakSet(); // videos already awaiting loadedmetadata
  const failedVideos = new WeakSet();  // videos that threw during initialization
  const knownShadowHosts = new Set();  // Elements confirmed to host open shadowRoots
  let topTabUrl = '';
  let lastInteractedCtrl = null;
  let lastSkipTimestamp = 0;
  let lastReportedInteractionTime = 0;

  const SVG_NS = 'http://www.w3.org/2000/svg';

  function createSvgIcon(width, height, viewBox, shapes, svgAttrs) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('width', String(width));
    svg.setAttribute('height', String(height));
    svg.setAttribute('viewBox', viewBox);
    svg.setAttribute('aria-hidden', 'true');
    if (svgAttrs) {
      for (const [k, v] of Object.entries(svgAttrs)) {
        svg.setAttribute(k, String(v));
      }
    }
    for (const s of shapes) {
      const el = document.createElementNS(SVG_NS, s.tag);
      for (const [k, v] of Object.entries(s.attrs)) {
        el.setAttribute(k, String(v));
      }
      svg.appendChild(el);
    }
    return svg;
  }

  function markUserInteraction(ctrl) {
    lastInteractedCtrl = ctrl;
    const now = Date.now();
    if (now - lastReportedInteractionTime > 1500 && isExtensionContextValid()) {
      lastReportedInteractionTime = now;
      try {
        chrome.runtime.sendMessage({ type: 'PLAYER_INTERACTION' }).catch(() => {});
      } catch (_) {}
    }
  }

  function notifyVideoDetected() {
    if (!isExtensionContextValid()) return;
    try {
      chrome.runtime.sendMessage({ type: 'VIDEO_DETECTED' }).catch(() => {});
    } catch (_) {}
  }

  function isAllowedOnThisPage(settings) {
    const extras = [];
    if (window.self !== window.top) {
      if (topTabUrl) extras.push(topTabUrl);
      if (document.referrer) extras.push(document.referrer);
    }
    return Config.matchesWhitelist(window.location.href, settings.whitelistEnabled, settings.whitelist, extras);
  }

  function collectShadowHostsFromSubtree(node) {
    if (!node || node.nodeType !== 1) return false;
    let foundNew = false;
    if (node.shadowRoot && !knownShadowHosts.has(node)) {
      knownShadowHosts.add(node);
      foundNew = true;
    }
    const walker = document.createTreeWalker(node, NodeFilter.SHOW_ELEMENT);
    let cur = walker.nextNode();
    let visited = 0;
    while (cur && visited < 4000) {
      visited++;
      if (cur.shadowRoot && !knownShadowHosts.has(cur)) {
        knownShadowHosts.add(cur);
        foundNew = true;
      }
      cur = walker.nextNode();
    }
    return foundNew;
  }

  function findAllVideos(rootNode, result) {
    const out = result || [];
    if (!rootNode) return out;
    if (rootNode.querySelectorAll) {
      const vids = rootNode.querySelectorAll('video');
      for (let i = 0; i < vids.length; i++) {
        out.push(vids[i]);
      }
    }
    // Descend only into tracked shadow roots instead of querySelectorAll('*') over the full DOM
    if (rootNode === document) {
      for (const host of knownShadowHosts) {
        if (!host.isConnected || !host.shadowRoot) {
          knownShadowHosts.delete(host);
          continue;
        }
        findAllVideos(host.shadowRoot, out);
      }
    } else if (rootNode.querySelectorAll) {
      // Inside an already-small shadow root, check nested shadow hosts safely
      const nested = rootNode.querySelectorAll('*');
      for (let i = 0; i < nested.length; i++) {
        if (nested[i].shadowRoot) {
          findAllVideos(nested[i].shadowRoot, out);
        }
      }
    }
    return out;
  }

  class VideoEnhancerController {
    constructor(video) {
      this.video = video;
      this.host = video.parentElement;
      this.adapter = Players ? Players.detectPlayerAdapter(window.location.href, video) : null;
      this.playerRoot = Players
        ? Players.resolvePlayerRoot(video, this.adapter)
        : (video.closest('.html5-video-player, [class*="player"], .video-js') || this.host);
      this.overlayRoot = this.playerRoot || this.host;

      this.pipeline = null;
      this.canvas = null;
      this.controlsEl = null;
      this.hudEl = null;
      this.splitHandleEl = null;
      this.splitLeftLabel = null;
      this.splitRightLabel = null;
      this.toastEl = null;
      this.resizeObserver = null;
      this.videoStyleObserver = null;
      this.lastTelemetry = null;
      this.active = false;
      this.playerActive = false;
      this.userToggled = false;
      this.corsWarned = false;
      this.drmWarned = false;
      this.drmProtected = Boolean(video && video.mediaKeys);
      this.skipBtn = null;
      this.osdBadge = null;
      this._osdTimer = null;
      this._controlsHideTimer = null;
      this._skipHideTimer = null;
      this._isPointerOverControls = false;
      this._isPointerInHotspot = false;
      this._isPointerOverSkip = false;
      this._isPointerInSkipHotspot = false;
      this._isCompact = false;
      this._controlsTopOffset = 12;
      this._lastPointerX = null;
      this._lastPointerY = null;
      this._moveTargets = [];
      this._boundHandlePlayerMove = null;
      this._boundHandlePlayerLeave = null;
      this._boundDocMove = null;
      this._boundDocLeave = null;
      this._boundWinBlur = null;
      this._boundWinResize = null;
      this._boundVisChange = null;
      this._boundFsChange = null;
      this._boundYtNav = null;
      this._boundWindowMove = null;
      this._boundWindowUp = null;
      this._videoListeners = [];

      if (!this.host) return;

      try {
        const hostStyle = window.getComputedStyle(this.host);
        if (hostStyle.position === 'static') {
          this.host.style.position = 'relative';
        }
        this.host.classList.add('anipure-host', 'lumascale-host');

        if (this.overlayRoot && this.overlayRoot !== this.host) {
          const rootStyle = window.getComputedStyle(this.overlayRoot);
          if (rootStyle.position === 'static') {
            this.overlayRoot.style.position = 'relative';
          }
        }

        this._createElements();
        this._bindEvents();
        this.applySettings(currentSettings);
        notifyVideoDetected();
      } catch (err) {
        this.destroy();
        throw err;
      }
    }

    _onVideo(eventName, handler, opts) {
      if (!this.video) return;
      this.video.addEventListener(eventName, handler, opts);
      this._videoListeners.push({ eventName, handler, opts });
    }

    _createElements() {
      // Built strictly with DOM APIs (no innerHTML) to satisfy YouTube Trusted Types CSP
      this.canvas = document.createElement('canvas');
      this.canvas.className = 'anipure-canvas lumascale-canvas ls-hidden';
      if (this.adapter && this.adapter.keepBelowSubtitles) {
        this.canvas.classList.add('ls-sub-safe');
      }
      if (this.video.nextSibling) {
        this.host.insertBefore(this.canvas, this.video.nextSibling);
      } else {
        this.host.appendChild(this.canvas);
      }

      const lang = I18n ? I18n.resolveLanguage(currentSettings.language) : 'ru';
      const rootEl = this.overlayRoot || this.host;

      // Overlay controls on player
      this.controlsEl = document.createElement('div');
      this.controlsEl.className = 'anipure-overlay-controls lumascale-overlay-controls';

      const toggleBtn = document.createElement('button');
      toggleBtn.type = 'button';
      toggleBtn.className = 'anipure-pill-btn lumascale-pill-btn';
      toggleBtn.dataset.act = 'toggle';
      toggleBtn.title = I18n ? I18n.t('playerToggleTitle', lang) : 'Включить или выключить улучшение';
      toggleBtn.appendChild(createSvgIcon(12, 12, '0 0 16 16', [
        { tag: 'path', attrs: { d: 'M2 14V2h4M14 2v4M14 2h-4M6 10l8-8' } }
      ], { fill: 'none', stroke: 'currentColor', 'stroke-width': '1.7' }));
      const toggleSpan = document.createElement('span');
      toggleSpan.className = 'ls-toggle-text';
      toggleSpan.textContent = I18n ? I18n.t('playerOff', lang) : 'AniPure: ВЫКЛ';
      toggleBtn.appendChild(toggleSpan);
      this.controlsEl.appendChild(toggleBtn);

      const splitBtn = document.createElement('button');
      splitBtn.type = 'button';
      splitBtn.className = 'anipure-pill-btn lumascale-pill-btn ls-hidden';
      splitBtn.dataset.act = 'split';
      splitBtn.title = I18n ? I18n.t('playerSplitTitle', lang) : 'Сравнение До / После';
      splitBtn.appendChild(createSvgIcon(12, 12, '0 0 16 16', [
        { tag: 'rect', attrs: { x: '2', y: '3', width: '12', height: '10', rx: '1.5' } },
        { tag: 'line', attrs: { x1: '8', y1: '3', x2: '8', y2: '13' } }
      ], { fill: 'none', stroke: 'currentColor', 'stroke-width': '1.6' }));
      const splitSpan = document.createElement('span');
      splitSpan.className = 'ls-split-text';
      splitSpan.textContent = I18n ? I18n.t('splitBtn', lang) : 'До / После';
      splitBtn.appendChild(splitSpan);
      this.controlsEl.appendChild(splitBtn);

      const shotBtn = document.createElement('button');
      shotBtn.type = 'button';
      shotBtn.className = 'anipure-pill-btn lumascale-pill-btn ls-hidden';
      shotBtn.dataset.act = 'screenshot';
      shotBtn.title = I18n
        ? I18n.t('screenshotTitle', lang, { key: currentSettings.hotkeyScreenshot || 'Alt+S' })
        : 'Чистый 4K/2K скриншот';
      shotBtn.appendChild(createSvgIcon(12, 12, '0 0 16 16', [
        { tag: 'path', attrs: { d: 'M2.5 5.5A1.5 1.5 0 0 1 4 4h1.5l1-1.5h3l1 1.5H12a1.5 1.5 0 0 1 1.5 1.5v6a1.5 1.5 0 0 1-1.5 1.5H4a1.5 1.5 0 0 1-1.5-1.5v-6z' } },
        { tag: 'circle', attrs: { cx: '8', cy: '8.5', r: '2.5' } }
      ], { fill: 'none', stroke: 'currentColor', 'stroke-width': '1.6' }));
      const shotSpan = document.createElement('span');
      shotSpan.className = 'ls-shot-text';
      shotSpan.textContent = I18n ? I18n.t('screenshotBtn', lang) : 'Снимок';
      shotBtn.appendChild(shotSpan);
      this.controlsEl.appendChild(shotBtn);

      rootEl.appendChild(this.controlsEl);

      this.hudEl = document.createElement('div');
      this.hudEl.className = 'anipure-hud lumascale-hud ls-hidden';
      rootEl.appendChild(this.hudEl);

      // Draggable split-screen divider mounted on overlayRoot (safe when video.parentElement height === 0 on YouTube)
      this.splitHandleEl = document.createElement('div');
      this.splitHandleEl.className = 'anipure-split-handle lumascale-split-handle ls-hidden';
      const splitKnob = document.createElement('div');
      splitKnob.className = 'anipure-split-knob lumascale-split-knob';
      splitKnob.appendChild(createSvgIcon(12, 12, '0 0 16 16', [
        { tag: 'path', attrs: { d: 'M5 4L2 8l3 4M11 4l3 4-3 4' } }
      ], { fill: 'none', stroke: 'currentColor', 'stroke-width': '1.8' }));
      this.splitHandleEl.appendChild(splitKnob);
      rootEl.appendChild(this.splitHandleEl);

      this.splitLeftLabel = document.createElement('div');
      this.splitLeftLabel.className = 'anipure-split-label lumascale-split-label ls-hidden';
      this.splitLeftLabel.textContent = I18n ? I18n.t('origLabel', lang) : 'Оригинал 720p';
      this.splitLeftLabel.style.left = '12px';
      rootEl.appendChild(this.splitLeftLabel);

      this.splitRightLabel = document.createElement('div');
      this.splitRightLabel.className = 'anipure-split-label lumascale-split-label ls-hidden';
      this.splitRightLabel.textContent = 'AniPure';
      this.splitRightLabel.style.right = '12px';
      rootEl.appendChild(this.splitRightLabel);

      // Skip opening / ending button (vertically centered, horizontally on the right)
      const skipSec = currentSettings.skipDuration || 85;
      const skipHotkey = currentSettings.hotkeySkip || 'Alt+X';
      this.skipBtn = document.createElement('button');
      this.skipBtn.className = 'anipure-skip-btn lumascale-skip-btn ls-hidden';
      this.skipBtn.type = 'button';
      this.skipBtn.title = I18n
        ? I18n.t('skipBtnTitle', lang, { sec: skipSec, key: skipHotkey })
        : `Пропустить опенинг / эндинг (${skipSec} сек) [${skipHotkey}]`;
      this.skipBtn.appendChild(createSvgIcon(13, 13, '0 0 16 16', [
        { tag: 'path', attrs: { d: 'M2 3.5l6 4.5-6 4.5V3.5zm7 0l6 4.5-6 4.5V3.5z' } }
      ], { fill: 'currentColor' }));
      const skipTextSpan = document.createElement('span');
      skipTextSpan.className = 'ls-skip-text';
      skipTextSpan.textContent = I18n ? I18n.t('skipBtn', lang, { sec: skipSec }) : `Пропуск (${skipSec} сек)`;
      this.skipBtn.appendChild(skipTextSpan);
      rootEl.appendChild(this.skipBtn);

      // OSD Feedback Badge
      this.osdBadge = document.createElement('div');
      this.osdBadge.className = 'anipure-osd-badge lumascale-osd-badge ls-hidden';
      rootEl.appendChild(this.osdBadge);
    }

    _bindEvents() {
      // Prevent player interaction (pause/seek) when clicking overlay controls
      this.controlsEl.addEventListener('mousedown', (e) => {
        markUserInteraction(this);
        e.stopPropagation();
      });
      this.controlsEl.addEventListener('mouseup', (e) => e.stopPropagation());
      this.controlsEl.addEventListener('click', (e) => {
        markUserInteraction(this);
        e.stopPropagation();
      });

      const toggleBtn = this.controlsEl.querySelector('[data-act="toggle"]');
      const splitBtn = this.controlsEl.querySelector('[data-act="split"]');

      toggleBtn.addEventListener('click', (e) => {
        markUserInteraction(this);
        e.stopPropagation();
        e.preventDefault();
        if (typeof toggleBtn.blur === 'function') toggleBtn.blur();
        if (this.video && this.video.mediaKeys) {
          this.drmProtected = true;
          const lang = I18n ? I18n.resolveLanguage(currentSettings.language) : 'ru';
          this._showToast(I18n ? I18n.t('toastDrm', lang) : 'AniPure: поток защищён DRM (Widevine)');
          return;
        }
        this.userToggled = true;
        this.playerActive = !this.playerActive;
        this._updatePlayerState();
        if (this.controlsEl) this.controlsEl.classList.add('ls-visible');
        this._reconcileAfterClick(e);
      });

      splitBtn.addEventListener('click', (e) => {
        markUserInteraction(this);
        e.stopPropagation();
        e.preventDefault();
        if (typeof splitBtn.blur === 'function') splitBtn.blur();
        savePartialSettings({ splitScreen: !currentSettings.splitScreen });
        if (this.controlsEl) this.controlsEl.classList.add('ls-visible');
        this._reconcileAfterClick(e);
      });

      const shotBtn = this.controlsEl.querySelector('[data-act="screenshot"]');
      if (shotBtn) {
        shotBtn.addEventListener('click', (e) => {
          markUserInteraction(this);
          e.stopPropagation();
          e.preventDefault();
          if (typeof shotBtn.blur === 'function') shotBtn.blur();
          this.captureScreenshot();
          if (this.controlsEl) this.controlsEl.classList.add('ls-visible');
          this._reconcileAfterClick(e);
        });
      }

      // Skip Opening button events
      if (this.skipBtn) {
        this.skipBtn.addEventListener('mousedown', (e) => {
          markUserInteraction(this);
          e.stopPropagation();
        });
        this.skipBtn.addEventListener('mouseup', (e) => e.stopPropagation());
        this.skipBtn.addEventListener('click', (e) => {
          markUserInteraction(this);
          e.stopPropagation();
          e.preventDefault();
          if (typeof this.skipBtn.blur === 'function') this.skipBtn.blur();
          this.skipOpening();
          if (!this._isSkipBlocked() && currentSettings.skipOpEnabled) {
            this.skipBtn.classList.add('ls-visible');
            this._scheduleHideSkip(1000);
          }
        });

        this.skipBtn.addEventListener('mouseenter', (e) => {
          markUserInteraction(this);
          this._updatePointerCoords(e);
          this._isPointerOverSkip = true;
          this._cancelSkipHideTimer();
          if (!this._isSkipBlocked() && currentSettings.skipOpEnabled) {
            this.skipBtn.classList.add('ls-visible');
          }
        });
        this.skipBtn.addEventListener('mousemove', (e) => {
          markUserInteraction(this);
          this._updatePointerCoords(e);
          e.stopPropagation();
          this._isPointerOverSkip = true;
          this._cancelSkipHideTimer();
          if (!this._isSkipBlocked() && currentSettings.skipOpEnabled) {
            this.skipBtn.classList.add('ls-visible');
          }
        });
        this.skipBtn.addEventListener('mouseleave', (e) => {
          this._updatePointerCoords(e);
          this._isPointerOverSkip = false;
          this._isPointerInSkipHotspot = false;
          this._checkSkipLeave();
        });
      }

      // Drag split-screen handle
      let dragging = false;
      const updateSplitFromClientX = (clientX) => {
        const rect = this.canvas.getBoundingClientRect();
        if (!rect.width) return;
        const pos = Config.clamp((clientX - rect.left) / rect.width, 0.05, 0.95);
        currentSettings.splitPosition = pos;
        this._syncSplitHandlePosition();
        if (this.pipeline) {
          this.pipeline.updateSettings(currentSettings);
        }
      };

      this.splitHandleEl.addEventListener('mousedown', (e) => {
        e.stopPropagation();
        e.preventDefault();
        dragging = true;
      });
      this._boundWindowMove = (e) => {
        if (!dragging) return;
        updateSplitFromClientX(e.clientX);
      };
      this._boundWindowUp = () => {
        if (!dragging) return;
        dragging = false;
        savePartialSettings({ splitPosition: currentSettings.splitPosition });
      };
      window.addEventListener('mousemove', this._boundWindowMove);
      window.addEventListener('mouseup', this._boundWindowUp);

      // Sync canvas geometry whenever video resizes or shifts inline style (e.g. YouTube top: -491px -> 0px)
      if (typeof ResizeObserver !== 'undefined') {
        this.resizeObserver = new ResizeObserver(() => this._syncGeometry());
        this.resizeObserver.observe(this.video);
        this.resizeObserver.observe(this.host);
        if (this.overlayRoot && this.overlayRoot !== this.host) {
          this.resizeObserver.observe(this.overlayRoot);
        }
      }

      if (typeof MutationObserver !== 'undefined' && ((this.adapter && this.adapter.observeVideoStyle) || this.video.classList.contains('html5-main-video'))) {
        this.videoStyleObserver = new MutationObserver(() => {
          this._syncGeometry();
          this._updateSkipAvailability();
        });
        this.videoStyleObserver.observe(this.video, { attributes: true, attributeFilter: ['style', 'class'] });
      }

      this._onVideo('loadedmetadata', () => {
        this.drmProtected = Boolean(this.video && this.video.mediaKeys);
        this._syncGeometry();
        this._updateSkipAvailability();
      });
      this._onVideo('loadeddata', () => {
        this._syncGeometry();
        this._updateSkipAvailability();
      });
      this._onVideo('playing', () => {
        this._syncGeometry();
        this._updateSkipAvailability();
      });
      this._onVideo('durationchange', () => {
        this._updateSkipAvailability();
      });
      this._onVideo('emptied', () => {
        this.corsWarned = false;
        this.drmWarned = false;
        this.drmProtected = Boolean(this.video && this.video.mediaKeys);
        if (this.pipeline) {
          this.pipeline.resetFrame();
        }
        this._updateSkipAvailability();
      });
      this._onVideo('encrypted', () => {
        this.drmProtected = true;
        if (this.canvas) this.canvas.classList.add('ls-hidden');
        if (this.pipeline) this.pipeline.drmProtected = true;
      });
      this._onVideo('play', () => {
        this._syncGeometry();
        this._updateSkipAvailability();
        if (this.active && this.pipeline) this.pipeline.start();
      });
      this._onVideo('seeked', () => {
        if (this.active && this.pipeline) {
          this.pipeline.refreshCurrentFrame();
        }
      });
      this._onVideo('enterpictureinpicture', () => {
        this._forceHideAllOverlays();
      });
      this._onVideo('leavepictureinpicture', () => {
        this._forceHideAllOverlays(true, 600);
        setTimeout(() => this._syncGeometry(), 60);
      });

      this._boundFsChange = () => {
        this._forceHideAllOverlays(true, 450);
        setTimeout(() => this._syncGeometry(), 80);
        setTimeout(() => this._syncGeometry(), 250);
      };
      document.addEventListener('fullscreenchange', this._boundFsChange);
      document.addEventListener('webkitfullscreenchange', this._boundFsChange);

      this._boundWinResize = () => {
        this._syncGeometry();
      };
      window.addEventListener('resize', this._boundWinResize, { passive: true });

      this._boundYtNav = () => {
        this.corsWarned = false;
        this.drmWarned = false;
        this.drmProtected = Boolean(this.video && this.video.mediaKeys);
        if (this.pipeline) this.pipeline.resetFrame();
        setTimeout(() => {
          this._syncGeometry();
          this._updateSkipAvailability();
        }, 120);
      };
      window.addEventListener('yt-navigate-finish', this._boundYtNav);

      // Direct hover on controls: stays visible only while pointer is over controls
      this.controlsEl.addEventListener('mouseenter', (e) => {
        markUserInteraction(this);
        this._updatePointerCoords(e);
        this._isPointerOverControls = true;
        this._cancelControlsHideTimer();
        this.controlsEl.classList.add('ls-visible');
      });
      this.controlsEl.addEventListener('mousemove', (e) => {
        e.stopPropagation();
        markUserInteraction(this);
        this._updatePointerCoords(e);
        this._isPointerOverControls = true;
        this._cancelControlsHideTimer();
        this.controlsEl.classList.add('ls-visible');
      });
      this.controlsEl.addEventListener('mouseleave', (e) => {
        this._updatePointerCoords(e);
        this._isPointerOverControls = false;
        this._isPointerInHotspot = false;
        this._checkControlsLeave();
      });

      // Corner / miniplayer trigger detection on player:
      // Hotspots wake the button and start an auto-hide timer; only direct button hover pins it.
      this._boundHandlePlayerMove = (e) => {
        markUserInteraction(this);
        this._updatePointerCoords(e);
        this._updateCompactMode();

        const root = this._getEffectiveRoot();
        if (!root) return;
        const rect = root.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return;

        this._isPointerOverControls = this._isElementHovered(this.controlsEl);
        this._isPointerOverSkip = this._isElementHovered(this.skipBtn);

        const { inControlsZone, inSkipZone } = this._getHotspotZones(rect, e.clientX, e.clientY);
        this._isPointerInHotspot = inControlsZone;
        this._isPointerInSkipHotspot = inSkipZone;

        if (this._isPointerOverControls) {
          this._cancelControlsHideTimer();
          if (this.controlsEl) this.controlsEl.classList.add('ls-visible');
        } else if (inControlsZone) {
          if (this.controlsEl) this.controlsEl.classList.add('ls-visible');
          this._scheduleHideControls(1000);
        } else if (this.controlsEl && this.controlsEl.classList.contains('ls-visible')) {
          this._checkControlsLeave();
        }

        const canSkip = currentSettings.skipOpEnabled && !this._isSkipBlocked();
        if (canSkip && this._isPointerOverSkip) {
          this._cancelSkipHideTimer();
          if (this.skipBtn) this.skipBtn.classList.add('ls-visible');
        } else if (canSkip && inSkipZone) {
          if (this.skipBtn) this.skipBtn.classList.add('ls-visible');
          this._scheduleHideSkip(1000);
        } else if (this.skipBtn && this.skipBtn.classList.contains('ls-visible')) {
          this._checkSkipLeave();
        }
      };

      this._boundHandlePlayerLeave = () => {
        this._lastPointerX = null;
        this._lastPointerY = null;
        this._isPointerOverControls = false;
        this._isPointerInHotspot = false;
        this._isPointerOverSkip = false;
        this._isPointerInSkipHotspot = false;
        this._checkControlsLeave();
        this._checkSkipLeave();
      };

      const targets = new Set([this.overlayRoot, this.host].filter(Boolean));
      this._moveTargets = Array.from(targets);
      this._moveTargets.forEach(el => {
        el.addEventListener('mousemove', this._boundHandlePlayerMove, { passive: true });
        el.addEventListener('pointermove', this._boundHandlePlayerMove, { passive: true });
        el.addEventListener('mouseleave', this._boundHandlePlayerLeave, { passive: true });
      });

      // Fallback document-level observer: only runs work when an overlay is visible
      this._boundDocMove = (e) => {
        const ctrlVis = this.controlsEl && this.controlsEl.classList.contains('ls-visible');
        const skipVis = this.skipBtn && this.skipBtn.classList.contains('ls-visible');
        if (!ctrlVis && !skipVis) return;

        this._updatePointerCoords(e);
        const root = this._getEffectiveRoot();
        const rect = root ? root.getBoundingClientRect() : null;
        const inRoot = rect && e.clientX >= rect.left && e.clientX <= rect.right &&
                       e.clientY >= rect.top && e.clientY <= rect.bottom;
        this._isPointerOverControls = this._isElementHovered(this.controlsEl);
        this._isPointerOverSkip = this._isElementHovered(this.skipBtn);

        if (!inRoot) {
          this._isPointerInHotspot = false;
          this._isPointerInSkipHotspot = false;
          if (ctrlVis && !this._isPointerOverControls) this._checkControlsLeave();
          if (skipVis && !this._isPointerOverSkip) this._checkSkipLeave();
        } else {
          if (ctrlVis && !this._isPointerOverControls && !this._controlsHideTimer) {
            this._scheduleHideControls(1000);
          }
          if (skipVis && !this._isPointerOverSkip && !this._skipHideTimer) {
            this._scheduleHideSkip(1000);
          }
        }
      };

      this._boundDocLeave = () => {
        this._forceHideAllOverlays(true);
      };
      this._boundWinBlur = () => {
        this._forceHideAllOverlays(true);
      };
      this._boundVisChange = () => {
        if (document.hidden) this._forceHideAllOverlays(false);
      };

      document.addEventListener('pointermove', this._boundDocMove, { passive: true });
      document.addEventListener('mouseleave', this._boundDocLeave);
      window.addEventListener('blur', this._boundWinBlur);
      document.addEventListener('visibilitychange', this._boundVisChange);
    }

    _updatePointerCoords(e) {
      if (e && typeof e.clientX === 'number' && typeof e.clientY === 'number') {
        if (e.clientX !== 0 || e.clientY !== 0 || e.isTrusted) {
          this._lastPointerX = e.clientX;
          this._lastPointerY = e.clientY;
        }
      }
    }

    _getEffectiveRoot() {
      const root = this.overlayRoot || this.host;
      if (root) {
        const r = root.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) return root;
      }
      return this.video || root;
    }

    _isElementHovered(el) {
      if (!el || el.classList.contains('ls-hidden')) return false;
      try {
        if (!el.matches(':hover')) return false;
      } catch (_) {
        return false;
      }
      if (this._lastPointerX !== null && this._lastPointerY !== null) {
        const r = el.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) {
          const pad = 4;
          if (this._lastPointerX < r.left - pad || this._lastPointerX > r.right + pad ||
              this._lastPointerY < r.top - pad || this._lastPointerY > r.bottom + pad) {
            return false;
          }
        }
      }
      return true;
    }

    _getHotspotZones(rect, x, y) {
      if (x === null || y === null || !rect || rect.width <= 0 || rect.height <= 0) {
        return { inControlsZone: false, inSkipZone: false };
      }
      if (this._isCompact) {
        const marginX = Math.min(48, Math.max(36, rect.width * 0.14));
        const inControlsZone = (x >= rect.left + marginX) &&
                               (x <= rect.right - marginX) &&
                               (y >= rect.top - 4) &&
                               (y <= rect.top + 48);
        const inSkipZone = (x >= rect.right - Math.min(rect.width * 0.40, 140)) &&
                           (x <= rect.right + 10) &&
                           (y >= rect.bottom - 90) &&
                           (y <= rect.bottom - 22);
        return { inControlsZone, inSkipZone };
      }
      const topOff = this._controlsTopOffset || 12;
      const inControlsZone = (x >= rect.right - 220) &&
                             (x <= rect.right + 10) &&
                             (y >= rect.top - 8) &&
                             (y <= rect.top + topOff + 42);
      const inSkipZone = (x >= rect.right - 135) &&
                         (x <= rect.right + 10) &&
                         (y >= rect.top + rect.height * 0.40) &&
                         (y <= rect.top + rect.height * 0.60);
      return { inControlsZone, inSkipZone };
    }

    _reconcileAfterClick(e) {
      this._updatePointerCoords(e);
      this._isPointerOverControls = this._isElementHovered(this.controlsEl);
      const root = this._getEffectiveRoot();
      if (root && this._lastPointerX !== null) {
        const { inControlsZone } = this._getHotspotZones(root.getBoundingClientRect(), this._lastPointerX, this._lastPointerY);
        this._isPointerInHotspot = inControlsZone;
      } else {
        this._isPointerInHotspot = false;
      }
      if (!this._isPointerOverControls) {
        this._scheduleHideControls(1000);
      }
    }

    _forceHideAllOverlays(schedule = false, delay = 1000) {
      this._lastPointerX = null;
      this._lastPointerY = null;
      this._isPointerOverControls = false;
      this._isPointerInHotspot = false;
      this._isPointerOverSkip = false;
      this._isPointerInSkipHotspot = false;
      if (schedule) {
        if (this.controlsEl && this.controlsEl.classList.contains('ls-visible')) {
          this._scheduleHideControls(delay);
        }
        if (this.skipBtn && this.skipBtn.classList.contains('ls-visible')) {
          this._scheduleHideSkip(delay);
        }
      } else {
        this._cancelControlsHideTimer();
        this._cancelSkipHideTimer();
        if (this.controlsEl) this.controlsEl.classList.remove('ls-visible');
        if (this.skipBtn) this.skipBtn.classList.remove('ls-visible');
      }
    }

    _cancelControlsHideTimer() {
      if (this._controlsHideTimer) {
        clearTimeout(this._controlsHideTimer);
        this._controlsHideTimer = null;
      }
    }

    _cancelSkipHideTimer() {
      if (this._skipHideTimer) {
        clearTimeout(this._skipHideTimer);
        this._skipHideTimer = null;
      }
    }

    _cancelHideTimer() {
      this._cancelControlsHideTimer();
      this._cancelSkipHideTimer();
    }

    _checkControlsLeave() {
      if (this._isPointerOverControls || this._controlsHideTimer) return;
      this._scheduleHideControls(1000);
    }

    _checkSkipLeave() {
      if (this._isPointerOverSkip || this._skipHideTimer) return;
      this._scheduleHideSkip(1000);
    }

    _scheduleHideControls(delay = 1000) {
      this._cancelControlsHideTimer();
      this._controlsHideTimer = setTimeout(() => {
        this._controlsHideTimer = null;
        this._isPointerOverControls = this._isElementHovered(this.controlsEl);
        if (this._isPointerOverControls) {
          if (this.controlsEl && this.controlsEl.classList.contains('ls-visible')) {
            this._scheduleHideControls(500);
          }
          return;
        }
        if (this.controlsEl) {
          this.controlsEl.classList.remove('ls-visible');
        }
      }, delay);
    }

    _scheduleHideSkip(delay = 1000) {
      this._cancelSkipHideTimer();
      this._skipHideTimer = setTimeout(() => {
        this._skipHideTimer = null;
        this._isPointerOverSkip = this._isElementHovered(this.skipBtn);
        if (this._isPointerOverSkip && !this._isSkipBlocked()) {
          if (this.skipBtn && this.skipBtn.classList.contains('ls-visible')) {
            this._scheduleHideSkip(500);
          }
          return;
        }
        if (this.skipBtn) {
          this.skipBtn.classList.remove('ls-visible');
        }
      }, delay);
    }

    _isLiveStream() {
      if (!this.video) return false;
      const dur = this.video.duration;
      if ((this.video.readyState >= 1 || this.video.srcObject) && !Number.isFinite(dur)) {
        return true;
      }
      const root = this.overlayRoot || this.host;
      if (Players && this.adapter && Players.isAdapterLive(this.adapter, window.location.href, root, this.video)) {
        return true;
      }
      if (root && root.classList) {
        if (root.classList.contains('vjs-live') ||
            root.classList.contains('jw-flag-live') ||
            root.classList.contains('plyr--is-live') ||
            root.classList.contains('ytp-live') ||
            root.classList.contains('is-live')) {
          return true;
        }
        if (root.querySelector) {
          if (root.querySelector('.ytp-time-display.ytp-live, [data-live="true"], [data-is-live="true"]')) {
            return true;
          }
          const badge = root.querySelector('.ytp-live-badge, [data-a-target="tw-stat-live"]');
          if (badge) {
            const st = window.getComputedStyle(badge);
            const r = badge.getBoundingClientRect();
            if (st.display !== 'none' && st.visibility !== 'hidden' && r.width > 0 && r.height > 0) {
              return true;
            }
          }
        }
      }
      return false;
    }

    _isAdPlaying() {
      if (!Players || !this.adapter) return false;
      return Players.isAdapterAd(this.adapter, this.overlayRoot || this.host);
    }

    _isShortsMode() {
      if (!Players || !this.adapter) return false;
      return Players.isAdapterShorts(this.adapter, window.location.href, this.overlayRoot || this.host);
    }

    _isSkipBlocked() {
      return this._isLiveStream() || this._isAdPlaying() || this._isShortsMode();
    }

    _updateCompactMode() {
      const root = this._getEffectiveRoot();
      if (!root) return false;
      const rect = root.getBoundingClientRect();
      const isSmallEnoughForMini = rect.width > 0 && rect.height > 0 && rect.width <= 640 && rect.height <= 420;
      const isMiniClass = isSmallEnoughForMini && Boolean(
        root.closest && root.closest('.ytp-miniplayer-ui, .ytp-miniplayer, ytd-miniplayer[active], [class*="miniplayer" i], [data-pip="true"]')
      );
      const compact = isMiniClass || (rect.width > 0 && rect.height > 0 && (rect.width <= 540 || rect.height <= 310));
      const ultraCompact = compact && rect.width > 0 && rect.width <= 420;
      this._isCompact = compact;

      if (this.controlsEl) {
        const isFs = Boolean(document.fullscreenElement || document.webkitFullscreenElement);
        const topOffset = compact
          ? 8
          : (Players ? Players.computeControlsTopOffset(this.adapter, root, isFs) : 12);
        this._controlsTopOffset = topOffset;
        if (!compact) {
          this.controlsEl.style.setProperty('--anipure-top-offset', topOffset + 'px');
        } else {
          this.controlsEl.style.removeProperty('--anipure-top-offset');
        }
      }

      [this.controlsEl, this.skipBtn, this.hudEl, this.splitLeftLabel, this.splitRightLabel].forEach(el => {
        if (!el) return;
        el.classList.toggle('ls-compact', compact);
        el.classList.toggle('ls-ultra-compact', ultraCompact);
      });
      return compact;
    }

    _updateSkipAvailability() {
      if (!this.skipBtn) return;
      const lang = I18n ? I18n.resolveLanguage(currentSettings.language) : 'ru';
      const skipSec = currentSettings.skipDuration || 85;
      const skipHotkey = currentSettings.hotkeySkip || 'Alt+X';
      const skipAllowed = Boolean(currentSettings.skipOpEnabled && !this._isSkipBlocked());

      if (this.skipBtn.classList.contains('ls-hidden') === skipAllowed) {
        this.skipBtn.classList.toggle('ls-hidden', !skipAllowed);
      }
      if (!skipAllowed) {
        this.skipBtn.classList.remove('ls-visible');
        this._isPointerOverSkip = false;
        this._isPointerInSkipHotspot = false;
        this._cancelSkipHideTimer();
      }
      const nextTitle = I18n
        ? I18n.t('skipBtnTitle', lang, { sec: skipSec, key: skipHotkey })
        : `Пропустить опенинг / эндинг (${skipSec} сек) [${skipHotkey}]`;
      if (this.skipBtn.title !== nextTitle) {
        this.skipBtn.title = nextTitle;
      }
      const skipTextNode = this.skipBtn.querySelector('.ls-skip-text');
      if (skipTextNode) {
        const nextText = I18n
          ? I18n.t('skipBtn', lang, { sec: skipSec })
          : `Пропуск (${skipSec} сек)`;
        if (skipTextNode.textContent !== nextText) {
          skipTextNode.textContent = nextText;
        }
      }
    }

    _syncGeometry() {
      if (!this.video || !this.host || !this.canvas) return;
      this._updateCompactMode();
      if (!this.active || this.drmProtected) {
        this.canvas.classList.add('ls-hidden');
        return;
      }
      const vRect = this.video.getBoundingClientRect();
      const hRect = this.host.getBoundingClientRect();
      if (vRect.width < 80 || vRect.height < 60) {
        this.canvas.classList.add('ls-hidden');
        return;
      }

      const sw = this.video.videoWidth || vRect.width;
      const sh = this.video.videoHeight || vRect.height;
      const vAspect = sw / sh;
      const boxAspect = vRect.width / vRect.height;
      const objectFit = (window.getComputedStyle(this.video).objectFit || 'contain').toLowerCase();

      let drawW = vRect.width;
      let drawH = vRect.height;
      let offsetX = vRect.left - hRect.left;
      let offsetY = vRect.top - hRect.top;

      if (objectFit === 'fill' || objectFit === 'cover') {
        this.canvas.style.objectFit = objectFit;
      } else {
        this.canvas.style.objectFit = 'fill';
        if (Math.abs(vAspect - boxAspect) > 0.01) {
          if (vAspect > boxAspect) {
            drawH = vRect.width / vAspect;
            offsetY += (vRect.height - drawH) * 0.5;
          } else {
            drawW = vRect.height * vAspect;
            offsetX += (vRect.width - drawW) * 0.5;
          }
        }
      }

      this.canvas.style.left = offsetX + 'px';
      this.canvas.style.top = offsetY + 'px';
      this.canvas.style.width = drawW + 'px';
      this.canvas.style.height = drawH + 'px';
      this._updateSplitLeftLabel();

      // Preserve subtitle layers (e.g. Crunchyroll Vilos libassjs-canvas / JW captions)
      if (this.adapter && this.adapter.keepBelowSubtitles && this.overlayRoot && this.overlayRoot.querySelector) {
        const subs = this.adapter.subtitleSelectors || [];
        for (const sel of subs) {
          try {
            const subEl = this.overlayRoot.querySelector(sel);
            if (subEl) {
              const z = parseInt(window.getComputedStyle(subEl).zIndex, 10);
              if (Number.isNaN(z) || z <= 1) {
                subEl.style.zIndex = '3';
              }
            }
          } catch (_) {}
        }
      }

      this._syncSplitHandlePosition();
    }

    _syncSplitHandlePosition() {
      if (!this.splitHandleEl || !this.canvas) return;
      const root = this.overlayRoot || this.host;
      const cRect = this.canvas.getBoundingClientRect();
      const rRect = root ? root.getBoundingClientRect() : null;
      if (cRect.width > 0 && cRect.height > 0 && rRect) {
        const relLeft = (cRect.left - rRect.left) + cRect.width * currentSettings.splitPosition;
        const relTop = cRect.top - rRect.top;
        this.splitHandleEl.style.left = relLeft + 'px';
        this.splitHandleEl.style.top = relTop + 'px';
        this.splitHandleEl.style.height = cRect.height + 'px';
        this.splitHandleEl.style.bottom = 'auto';
        return;
      }
      const leftPx = parseFloat(this.canvas.style.left || '0');
      const widthPx = parseFloat(this.canvas.style.width || '0');
      if (!widthPx) return;
      this.splitHandleEl.style.left = (leftPx + widthPx * currentSettings.splitPosition) + 'px';
    }

    _showToast(message) {
      const root = this.overlayRoot || this.host;
      if (!root) return;
      if (this.toastEl) this.toastEl.remove();
      const el = document.createElement('div');
      el.className = 'anipure-toast lumascale-toast';
      el.textContent = message;
      root.appendChild(el);
      this.toastEl = el;
      setTimeout(() => {
        if (this.toastEl === el) {
          el.remove();
          this.toastEl = null;
        }
      }, 3600);
    }

    applySettings(settings) {
      currentSettings = settings;
      if (!isExtensionContextValid() && typeof settings.enabled === 'boolean') {
        this.playerActive = Boolean(settings.enabled);
      }
      this._updatePlayerState();
    }

    _updateSplitLeftLabel() {
      if (!this.splitLeftLabel) return;
      const lang = I18n ? I18n.resolveLanguage(currentSettings.language) : 'ru';
      const vh = this.video && this.video.videoHeight ? Math.round(this.video.videoHeight) : 0;
      if (vh > 0) {
        this.splitLeftLabel.textContent = I18n
          ? I18n.t('origLabelDynamic', lang, { h: vh })
          : (lang === 'ru' ? `Оригинал ${vh}p` : `Original ${vh}p`);
      } else {
        this.splitLeftLabel.textContent = I18n
          ? I18n.t('origLabelPlain', lang)
          : (lang === 'ru' ? 'Оригинал' : 'Original');
      }
    }

    _updatePlayerState() {
      const allowed = isAllowedOnThisPage(currentSettings);
      if (this.video && this.video.mediaKeys) {
        this.drmProtected = true;
      }
      if (currentSettings.autoEnable && !this.userToggled && currentSettings.enabled && allowed && !this.drmProtected) {
        this.playerActive = true;
      }
      const shouldRun = Boolean(this.playerActive && currentSettings.enabled && allowed && !this.drmProtected);
      this.active = shouldRun;

      const lang = I18n ? I18n.resolveLanguage(currentSettings.language) : 'ru';
      this.controlsEl.classList.toggle('ls-hidden', !currentSettings.showPlayerButton);
      const toggleBtn = this.controlsEl.querySelector('[data-act="toggle"]');
      const splitBtn = this.controlsEl.querySelector('[data-act="split"]');
      toggleBtn.classList.toggle('ls-active', shouldRun);
      toggleBtn.setAttribute('aria-pressed', String(shouldRun));
      toggleBtn.title = I18n ? I18n.t('playerToggleTitle', lang) : 'Включить или выключить улучшение';
      toggleBtn.querySelector('.ls-toggle-text').textContent = shouldRun
        ? (I18n ? I18n.t('playerOn', lang) : 'AniPure: ВКЛ')
        : (I18n ? I18n.t('playerOff', lang) : 'AniPure: ВЫКЛ');

      const splitAllowed = Boolean(shouldRun && currentSettings.splitScreen);
      splitBtn.classList.toggle('ls-hidden', !splitAllowed);
      splitBtn.classList.toggle('ls-active', splitAllowed);
      splitBtn.setAttribute('aria-pressed', String(splitAllowed));
      splitBtn.title = I18n ? I18n.t('playerSplitTitle', lang) : 'Сравнение До / После';
      const splitTextNode = splitBtn.querySelector('span');
      if (splitTextNode) {
        splitTextNode.textContent = I18n ? I18n.t('splitBtn', lang) : 'До / После';
      }

      const shotBtn = this.controlsEl.querySelector('[data-act="screenshot"]');
      if (shotBtn) {
        shotBtn.classList.toggle('ls-hidden', !shouldRun);
        shotBtn.title = I18n
          ? I18n.t('screenshotTitle', lang, { key: currentSettings.hotkeyScreenshot || 'Alt+S' })
          : `Чистый 4K/2K скриншот (${currentSettings.hotkeyScreenshot || 'Alt+S'})`;
        const shotTextNode = shotBtn.querySelector('.ls-shot-text');
        if (shotTextNode) {
          shotTextNode.textContent = I18n ? I18n.t('screenshotBtn', lang) : 'Снимок';
        }
      }

      this._updateCompactMode();
      this._updateSkipAvailability();

      this.splitHandleEl.classList.toggle('ls-hidden', !splitAllowed);
      this.splitLeftLabel.classList.toggle('ls-hidden', !splitAllowed);
      this.splitRightLabel.classList.toggle('ls-hidden', !splitAllowed);
      this.hudEl.classList.toggle('ls-hidden', !(shouldRun && currentSettings.showHud));

      this._updateSplitLeftLabel();
      const modeObj = Config.ENHANCEMENT_MODES[currentSettings.mode];
      this.splitRightLabel.textContent = modeObj ? modeObj.label : 'AniPure';

      if (shouldRun) {
        this._syncGeometry();
        this.canvas.classList.remove('ls-hidden');
        if (!this.pipeline) {
          try {
            this.pipeline = new PipelineClass(this.video, this.canvas, currentSettings, {
              onTelemetry: (t) => {
                t.adapterName = this.adapter ? this.adapter.name : null;
                this.lastTelemetry = t;
                this._renderHud(t);
              },
              onCorsBlocked: () => {
                this.canvas.classList.add('ls-hidden');
                if (!this.corsWarned) {
                  this.corsWarned = true;
                  this._showToast(I18n ? I18n.t('toastCors', lang) : 'AniPure: видео защищено CORS/DRM на этом домене');
                }
              },
              onDrmDetected: () => {
                this.drmProtected = true;
                this.canvas.classList.add('ls-hidden');
                if (!this.drmWarned) {
                  this.drmWarned = true;
                  this._showToast(I18n ? I18n.t('toastDrm', lang) : 'AniPure: поток защищён DRM (Widevine)');
                }
              },
              onContextLost: () => {
                this.canvas.classList.add('ls-hidden');
                this._showToast(I18n ? I18n.t('toastContextLost', lang) : 'AniPure: потерян контекст GPU, восстановление...');
              },
              onContextRestored: () => {
                if (this.active) {
                  this._syncGeometry();
                  this.canvas.classList.remove('ls-hidden');
                  this.pipeline.start();
                }
              },
              onAutoThrottle: (info) => {
                const patch = { tier: info.nextTier };
                if (info.disableInterpolation) patch.interpolation = 'off';
                const tierLabel = (Config.PERFORMANCE_TIERS[info.nextTier] || {}).label || info.nextTier;
                const tierName = I18n ? I18n.t('tier_' + info.nextTier, lang) : tierLabel;
                this._showToast(I18n
                  ? I18n.t('toastThrottle', lang, { tier: tierName })
                  : ('Авто-оптимизация: переключено на «' + tierLabel + '» для плавности'));
                savePartialSettings(patch);
              }
            });
            this.pipeline.start();
          } catch (err) {
            this.canvas.classList.add('ls-hidden');
            this._showToast(I18n
              ? I18n.t('toastWebglErr', lang, { err: err.message })
              : ('AniPure: ошибка WebGL2 — ' + err.message));
          }
        } else {
          this.pipeline.updateSettings(currentSettings);
          this.pipeline.start();
        }
      } else {
        this.canvas.classList.add('ls-hidden');
        if (this.pipeline) {
          this.pipeline.stop();
        }
      }
    }

    _renderHud(t) {
      if (!this.hudEl || !t) return;
      const lang = I18n ? I18n.resolveLanguage(currentSettings.language) : 'ru';
      const tierLabel = I18n ? I18n.t('tier_' + t.tier, lang) : ((Config.PERFORMANCE_TIERS[t.tier] || {}).label || t.tier);
      const flowTag = t.interpolation && t.interpolation !== 'off' ? ` | ${t.interpolation} FPS` : '';
      const fpsText = t.paused ? (I18n ? I18n.t('hudPause', lang) : 'Пауза') : `${t.outputFps} FPS`;
      const msSuffix = lang === 'ru' ? ' мс' : ' ms';
      const msText = t.renderMs < 0.1 ? (lang === 'ru' ? '< 0.1 мс' : '< 0.1 ms') : `${t.renderMs.toFixed(1)}${msSuffix}`;
      this.hudEl.textContent = `${t.srcWidth}x${t.srcHeight} -> ${t.outWidth}x${t.outHeight} | ${msText} | ${fpsText} | ${tierLabel}${flowTag}`;
    }

    async captureScreenshot() {
      const lang = I18n ? I18n.resolveLanguage(currentSettings.language) : 'ru';
      if (!this.active || !this.pipeline || !this.canvas) {
        this._showToast(I18n ? I18n.t('toastShotNotReady', lang) : 'AniPure: видеопоток не активен');
        return;
      }
      try {
        const blob = await this.pipeline.captureCleanScreenshot();
        if (!blob) throw new Error('Не удалось получить кадр');

        const now = new Date();
        const pad = (n) => String(n).padStart(2, '0');
        const timeStr = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}_${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`;
        const w = this.canvas.width || 1920;
        const h = this.canvas.height || 1080;
        let site = 'video';
        try { site = (window.location.hostname || 'stream').replace(/[^a-zA-Z0-9.-]/g, '_'); } catch (_) {}
        const filename = `AniPure_${site}_${w}x${h}_${timeStr}.png`;

        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        setTimeout(() => {
          a.remove();
          URL.revokeObjectURL(url);
        }, 1200);

        const msg = I18n
          ? I18n.t('toastShotSaved', lang, { res: `${w}x${h}` })
          : `AniPure: скриншот сохранён (${w}x${h})`;
        this._showToast(msg);
      } catch (err) {
        this._showToast('AniPure: ошибка скриншота — ' + err.message);
      }
    }

    skipOpening() {
      if (!this.video || typeof this.video.currentTime !== 'number') return false;
      if (this.video.readyState < 1 && !this.video.srcObject) return false;
      if (this._isSkipBlocked()) return false;

      const now = Date.now();
      if (now - lastSkipTimestamp < 400) {
        return false;
      }

      const sec = typeof currentSettings.skipDuration === 'number' ? currentSettings.skipDuration : 85;
      const current = this.video.currentTime;
      const duration = Number.isFinite(this.video.duration) && this.video.duration > 0
        ? this.video.duration
        : Infinity;

      const maxTime = Number.isFinite(duration) ? Math.max(current, duration - 0.5) : Infinity;
      const targetTime = Math.max(current, Math.min(current + sec, maxTime));
      const actualDelta = Math.round(targetTime - current);

      if (actualDelta <= 0) {
        return false;
      }

      try {
        this.video.currentTime = targetTime;
      } catch (_) {
        return false;
      }

      lastSkipTimestamp = now;

      if (this.pipeline && this.active) {
        this.pipeline.refreshCurrentFrame();
      }

      this._showOsdBadge(actualDelta);
      return true;
    }

    _showOsdBadge(sec) {
      if (!this.osdBadge) return;
      const lang = I18n ? I18n.resolveLanguage(currentSettings.language) : 'ru';
      const osdText = I18n ? I18n.t('skipOsd', lang, { sec }) : `+${sec} ${lang === 'ru' ? 'сек' : 's'}`;

      while (this.osdBadge.firstChild) {
        this.osdBadge.removeChild(this.osdBadge.firstChild);
      }

      this.osdBadge.appendChild(createSvgIcon(18, 18, '0 0 16 16', [
        { tag: 'path', attrs: { d: 'M2 3.5l6 4.5-6 4.5V3.5zm7 0l6 4.5-6 4.5V3.5z' } }
      ], { fill: 'currentColor' }));

      const osdSpan = document.createElement('span');
      osdSpan.textContent = osdText;
      this.osdBadge.appendChild(osdSpan);

      this.osdBadge.classList.remove('ls-hidden');
      this.osdBadge.classList.add('ls-show');

      if (this._osdTimer) clearTimeout(this._osdTimer);
      this._osdTimer = setTimeout(() => {
        if (this.osdBadge) {
          this.osdBadge.classList.remove('ls-show');
          setTimeout(() => {
            if (this.osdBadge && !this.osdBadge.classList.contains('ls-show')) {
              this.osdBadge.classList.add('ls-hidden');
            }
          }, 250);
        }
      }, 700);
    }

    destroy() {
      if (lastInteractedCtrl === this) {
        lastInteractedCtrl = null;
      }
      this._cancelHideTimer();
      if (this._osdTimer) clearTimeout(this._osdTimer);
      if (this.resizeObserver) this.resizeObserver.disconnect();
      if (this.videoStyleObserver) this.videoStyleObserver.disconnect();
      if (this._moveTargets && this._boundHandlePlayerMove) {
        this._moveTargets.forEach(el => {
          el.removeEventListener('mousemove', this._boundHandlePlayerMove);
          el.removeEventListener('pointermove', this._boundHandlePlayerMove);
          el.removeEventListener('mouseleave', this._boundHandlePlayerLeave);
        });
        this._moveTargets = [];
      }
      if (this.video && this._videoListeners.length) {
        this._videoListeners.forEach(({ eventName, handler, opts }) => {
          this.video.removeEventListener(eventName, handler, opts);
        });
        this._videoListeners = [];
      }
      if (this._boundDocMove) document.removeEventListener('pointermove', this._boundDocMove);
      if (this._boundDocLeave) document.removeEventListener('mouseleave', this._boundDocLeave);
      if (this._boundWinBlur) window.removeEventListener('blur', this._boundWinBlur);
      if (this._boundWinResize) window.removeEventListener('resize', this._boundWinResize);
      if (this._boundVisChange) document.removeEventListener('visibilitychange', this._boundVisChange);
      if (this._boundYtNav) window.removeEventListener('yt-navigate-finish', this._boundYtNav);
      if (this._boundFsChange) {
        document.removeEventListener('fullscreenchange', this._boundFsChange);
        document.removeEventListener('webkitfullscreenchange', this._boundFsChange);
      }
      if (this._boundWindowMove) window.removeEventListener('mousemove', this._boundWindowMove);
      if (this._boundWindowUp) window.removeEventListener('mouseup', this._boundWindowUp);
      if (this.pipeline) this.pipeline.destroy();
      [this.canvas, this.controlsEl, this.skipBtn, this.osdBadge, this.hudEl, this.splitHandleEl, this.splitLeftLabel, this.splitRightLabel, this.toastEl]
        .forEach(el => { if (el && el.parentNode) el.parentNode.removeChild(el); });
    }
  }

  function scanAndAttach() {
    const videos = findAllVideos(document);
    videos.forEach(v => {
      if (!attachedVideos.has(v) && !failedVideos.has(v)) {
        const rect = v.getBoundingClientRect();
        if (rect.width >= 120 || v.videoWidth >= 120 || v.readyState >= 1) {
          try {
            attachedVideos.set(v, new VideoEnhancerController(v));
          } catch (_) {
            failedVideos.add(v);
          }
        } else if (!pendingVideos.has(v)) {
          pendingVideos.add(v);
          v.addEventListener('loadedmetadata', () => {
            pendingVideos.delete(v);
            if (!attachedVideos.has(v) && !failedVideos.has(v)) {
              try {
                attachedVideos.set(v, new VideoEnhancerController(v));
              } catch (_) {
                failedVideos.add(v);
              }
            }
          }, { once: true });
        }
      }
    });

    // Prune removed videos and keep live/compact state synced
    for (const [v, ctrl] of attachedVideos.entries()) {
      if (!document.contains(v) && !v.isConnected) {
        ctrl.destroy();
        attachedVideos.delete(v);
      } else {
        ctrl._updateCompactMode();
        ctrl._updateSkipAvailability();
      }
    }
  }

  function applySettingsToAll(newSettings) {
    currentSettings = Config.mergeSettings(newSettings);
    attachedVideos.forEach(ctrl => ctrl.applySettings(currentSettings));
  }

  function isExtensionContextValid() {
    try {
      return Boolean(typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.id);
    } catch (_) {
      return false;
    }
  }

  function savePartialSettings(patch) {
    const updated = Config.mergeSettings({ ...currentSettings, ...patch });
    applySettingsToAll(updated);
    if (!isExtensionContextValid()) return;
    try {
      if (chrome.storage && chrome.storage.local) {
        chrome.storage.local.set({ anipureSettings: updated });
      }
      chrome.runtime.sendMessage({ type: 'BROADCAST_SETTINGS', settings: updated }).catch(() => {});
    } catch (_) {}
  }

  // Initial shadow host discovery (single bounded pass)
  if (document.body) {
    collectShadowHostsFromSubtree(document.body);
  }

  // Load initial settings & top-tab URL (for iframe whitelist support)
  if (isExtensionContextValid() && chrome.storage && chrome.storage.local) {
    try {
      if (window.self !== window.top) {
        chrome.runtime.sendMessage({ type: 'GET_TOP_TAB_URL' }, (res) => {
          if (chrome.runtime.lastError) return;
          if (res && res.url) {
            topTabUrl = res.url;
            attachedVideos.forEach(ctrl => ctrl._updatePlayerState());
          }
        });
      }

      chrome.storage.local.get(['anipureSettings', 'lumascaleSettings'], (res) => {
        if (!isExtensionContextValid()) return;
        const s = res ? (res.anipureSettings || res.lumascaleSettings) : null;
        applySettingsToAll(s);
        scanAndAttach();
      });

      chrome.storage.onChanged.addListener((changes, area) => {
        if (!isExtensionContextValid()) return;
        if (area === 'local') {
          if (changes.anipureSettings) {
            applySettingsToAll(changes.anipureSettings.newValue);
          } else if (changes.lumascaleSettings) {
            applySettingsToAll(changes.lumascaleSettings.newValue);
          }
        }
      });

      chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
        if (!msg || !msg.type || !isExtensionContextValid()) return false;
        if (msg.type === 'SETTINGS_UPDATED') {
          applySettingsToAll(msg.settings);
          sendResponse({ ok: true });
          return false;
        }
        if (msg.type === 'GET_TELEMETRY') {
          let best = null;
          let drmProtected = false;
          let adapterName = null;
          for (const ctrl of attachedVideos.values()) {
            if (ctrl.adapter && !adapterName) adapterName = ctrl.adapter.name;
            if (ctrl.drmProtected) drmProtected = true;
            if (ctrl.lastTelemetry) {
              best = ctrl.lastTelemetry;
              break;
            } else if (ctrl.pipeline) {
              best = ctrl.pipeline.getTelemetry();
              best.adapterName = ctrl.adapter ? ctrl.adapter.name : null;
              break;
            }
          }
          sendResponse({
            videoCount: attachedVideos.size,
            telemetry: best,
            drmProtected,
            adapterName,
            url: window.location.href
          });
          return false;
        }
        if (msg.type === 'EXECUTE_SCREENSHOT') {
          const done = triggerActiveScreenshot();
          sendResponse({ ok: done });
          return false;
        }
        if (msg.type === 'EXECUTE_SKIP_OP') {
          const done = triggerActiveSkipOp();
          sendResponse({ ok: done });
          return false;
        }
        return false;
      });
    } catch (_) {}
  } else {
    // Standalone demo page mode
    window.AniPureContentApi = {
      applySettings: applySettingsToAll,
      getSettings: () => currentSettings,
      getTelemetry: () => {
        for (const ctrl of attachedVideos.values()) {
          if (ctrl.pipeline) {
            const t = ctrl.pipeline.getTelemetry();
            t.adapterName = ctrl.adapter ? ctrl.adapter.name : null;
            return t;
          }
        }
        return null;
      },
      skipOpening: triggerActiveSkipOp,
      rescan: scanAndAttach
    };
    window.LumaScaleContentApi = window.AniPureContentApi;
    scanAndAttach();
  }

  function triggerActiveScreenshot() {
    if (lastInteractedCtrl && lastInteractedCtrl.active && !lastInteractedCtrl.video.ended) {
      lastInteractedCtrl.captureScreenshot();
      return true;
    }
    for (const ctrl of attachedVideos.values()) {
      if (ctrl.active && !ctrl.video.ended) {
        ctrl.captureScreenshot();
        return true;
      }
    }
    for (const ctrl of attachedVideos.values()) {
      if (ctrl.active) {
        ctrl.captureScreenshot();
        return true;
      }
    }
    return false;
  }

  function triggerActiveSkipOp() {
    if (!currentSettings.skipOpEnabled) return false;
    const now = Date.now();
    if (now - lastSkipTimestamp < 400) {
      return false;
    }

    const candidates = [];

    if (lastInteractedCtrl && attachedVideos.has(lastInteractedCtrl.video)) {
      const v = lastInteractedCtrl.video;
      if (document.contains(v) && v.isConnected && !v.ended && (v.readyState >= 1 || v.srcObject || !v.paused)) {
        candidates.push(lastInteractedCtrl);
      }
    }

    const playing = [];
    for (const ctrl of attachedVideos.values()) {
      if (candidates.includes(ctrl)) continue;
      const v = ctrl.video;
      if (v && !v.paused && !v.ended && (v.readyState >= 1 || v.srcObject)) {
        const rect = v.getBoundingClientRect();
        const area = rect.width * rect.height;
        const isAudible = !v.muted && v.volume > 0;
        playing.push({ ctrl, area, isAudible });
      }
    }
    if (playing.length > 0) {
      playing.sort((a, b) => {
        if (a.isAudible !== b.isAudible) return b.isAudible ? 1 : -1;
        return b.area - a.area;
      });
      playing.forEach(p => candidates.push(p.ctrl));
    }

    const others = [];
    for (const ctrl of attachedVideos.values()) {
      if (candidates.includes(ctrl)) continue;
      const v = ctrl.video;
      if (v && !v.ended && (v.readyState >= 1 || v.srcObject)) {
        const rect = v.getBoundingClientRect();
        const area = rect.width * rect.height + (ctrl.active ? 100000 : 0);
        others.push({ ctrl, area });
      }
    }
    others.sort((a, b) => b.area - a.area);
    others.forEach(o => candidates.push(o.ctrl));

    for (const ctrl of candidates) {
      if (ctrl.skipOpening()) {
        lastInteractedCtrl = ctrl;
        return true;
      }
    }
    return false;
  }

  window.addEventListener('message', (e) => {
    if (isExtensionContextValid()) return;
    if (!e.data || typeof e.data !== 'object') return;

    if (e.data.type === 'ANIPURE_EXECUTE_SCREENSHOT') {
      const done = triggerActiveScreenshot();
      if (!done && window.frames.length > 0) {
        for (let i = 0; i < window.frames.length; i++) {
          try {
            window.frames[i].postMessage({ type: 'ANIPURE_EXECUTE_SCREENSHOT' }, '*');
          } catch (_) {}
        }
      }
    }
    if (e.data.type === 'ANIPURE_EXECUTE_SKIP_OP') {
      const done = triggerActiveSkipOp();
      if (!done && window.frames.length > 0) {
        for (let i = 0; i < window.frames.length; i++) {
          try {
            window.frames[i].postMessage({ type: 'ANIPURE_EXECUTE_SKIP_OP' }, '*');
          } catch (_) {}
        }
      }
    }
  });

  const CYRILLIC_KEY_MAP = {
    'й':'Q','ц':'W','у':'E','к':'R','е':'T','н':'Y','г':'U','ш':'I','щ':'O','з':'P',
    'х':'[','ъ':']','ф':'A','ы':'S','в':'D','а':'F','п':'G','р':'H','о':'J','л':'K',
    'д':'L','ж':';','э':"'",'я':'Z','ч':'X','с':'C','м':'V','и':'B','т':'N','ь':'M',
    'б':',','ю':'.'
  };

  function extractKey(e) {
    if (!e) return '';
    if (e.code && e.code.startsWith('Key')) return e.code.slice(3).toUpperCase();
    if (e.code && e.code.startsWith('Digit')) return e.code.slice(5);
    if (e.code && e.code.startsWith('F') && /^F\d+$/.test(e.code)) return e.code;
    if (e.code === 'Space' || e.key === ' ') return 'Space';
    const raw = (e.key || '').toLowerCase();
    if (CYRILLIC_KEY_MAP[raw]) return CYRILLIC_KEY_MAP[raw];
    if (e.key && e.key.length === 1) return e.key.toUpperCase();
    return e.key || '';
  }

  function formatKeyCombo(e) {
    const parts = [];
    if (e.ctrlKey) parts.push('Ctrl');
    if (e.altKey) parts.push('Alt');
    if (e.shiftKey) parts.push('Shift');
    if (e.metaKey) parts.push('Meta');
    const k = extractKey(e);
    if (!k || ['Control', 'Alt', 'Shift', 'Meta'].includes(k)) return null;
    parts.push(k);
    return parts.join('+');
  }

  function matchesCombo(e, targetCombo) {
    if (!targetCombo) return false;
    const cur = formatKeyCombo(e);
    if (!cur) return false;
    return cur.toLowerCase() === targetCombo.trim().toLowerCase();
  }

  window.addEventListener('keydown', (e) => {
    if (e.repeat) return;

    const target = e.target;
    if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) {
      return;
    }

    const desiredHotkey = currentSettings.hotkeyScreenshot || 'Alt+S';
    if (matchesCombo(e, desiredHotkey)) {
      const executedLocally = triggerActiveScreenshot();
      if (executedLocally) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      if (isExtensionContextValid()) {
        e.preventDefault();
        e.stopPropagation();
        try {
          chrome.runtime.sendMessage({ type: 'TRIGGER_SCREENSHOT' }).catch(() => {});
        } catch (_) {}
      } else {
        try {
          for (let i = 0; i < window.frames.length; i++) {
            try { window.frames[i].postMessage({ type: 'ANIPURE_EXECUTE_SCREENSHOT' }, '*'); } catch (_) {}
          }
          if (window.parent && window.parent !== window) {
            window.parent.postMessage({ type: 'ANIPURE_EXECUTE_SCREENSHOT' }, '*');
          }
        } catch (_) {}
      }
      return;
    }

    const desiredSkipHotkey = currentSettings.hotkeySkip || 'Alt+X';
    if (currentSettings.skipOpEnabled && matchesCombo(e, desiredSkipHotkey)) {
      const executedLocally = triggerActiveSkipOp();
      if (executedLocally) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      if (isExtensionContextValid()) {
        e.preventDefault();
        e.stopPropagation();
        try {
          chrome.runtime.sendMessage({ type: 'TRIGGER_SKIP_OP' }).catch(() => {});
        } catch (_) {}
      } else {
        try {
          for (let i = 0; i < window.frames.length; i++) {
            try { window.frames[i].postMessage({ type: 'ANIPURE_EXECUTE_SKIP_OP' }, '*'); } catch (_) {}
          }
          if (window.parent && window.parent !== window) {
            window.parent.postMessage({ type: 'ANIPURE_EXECUTE_SKIP_OP' }, '*');
          }
        } catch (_) {}
      }
      return;
    }
  }, true);

  let moPendingTimer = null;
  const mo = new MutationObserver((mutations) => {
    let hasRelevantChange = false;
    for (let i = 0; i < mutations.length; i++) {
      const m = mutations[i];
      const t = m.target;
      if (t && t.closest && t.closest('.anipure-overlay-controls, .anipure-skip-btn, .anipure-osd-badge, .anipure-hud, .anipure-toast')) {
        continue;
      }
      if (m.addedNodes && m.addedNodes.length > 0) {
        for (let j = 0; j < m.addedNodes.length; j++) {
          const n = m.addedNodes[j];
          if (n.nodeType !== 1) continue;
          if (n.tagName === 'VIDEO' || (n.querySelector && n.querySelector('video'))) {
            hasRelevantChange = true;
          }
          if (collectShadowHostsFromSubtree(n)) {
            hasRelevantChange = true;
          }
        }
      }
      if (m.removedNodes && m.removedNodes.length > 0 && attachedVideos.size > 0) {
        hasRelevantChange = true;
      }
    }
    if (!hasRelevantChange || moPendingTimer) return;
    moPendingTimer = setTimeout(() => {
      moPendingTimer = null;
      scanAndAttach();
    }, 150);
  });
  mo.observe(document.documentElement || document.body, { childList: true, subtree: true });

  const scanTimer = setInterval(() => {
    if (typeof chrome !== 'undefined' && chrome.runtime && !isExtensionContextValid()) {
      clearInterval(scanTimer);
      mo.disconnect();
      return;
    }
    scanAndAttach();
  }, 3000);
})();
