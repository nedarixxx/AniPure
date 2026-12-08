(function () {
  'use strict';

  const Config = window.AniPureConfig || window.LumaScaleConfig;
  const I18n = window.AniPureI18n || window.LumaScaleI18n;
  const PipelineClass = window.WebGLVideoPipeline;
  if (!Config || !PipelineClass) return;

  let currentSettings = Config.mergeSettings(null);
  const attachedVideos = new Map(); // video -> controller
  let lastInteractedCtrl = null;
  let lastSkipTimestamp = 0;
  let lastReportedInteractionTime = 0;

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

  function isAllowedOnThisPage(settings) {
    return Config.matchesWhitelist(window.location.href, settings.whitelistEnabled, settings.whitelist);
  }

  function findAllVideos(rootNode, result) {
    const out = result || [];
    if (!rootNode) return out;
    if (rootNode.querySelectorAll) {
      rootNode.querySelectorAll('video').forEach(v => out.push(v));
      rootNode.querySelectorAll('*').forEach(el => {
        if (el.shadowRoot) {
          findAllVideos(el.shadowRoot, out);
        }
      });
    }
    return out;
  }

  class VideoEnhancerController {
    constructor(video) {
      this.video = video;
      this.host = video.parentElement;
      this.playerRoot = video.closest('.html5-video-player, [class*="player"], .video-js') || this.host;
      this.pipeline = null;
      this.canvas = null;
      this.controlsEl = null;
      this.hudEl = null;
      this.splitHandleEl = null;
      this.splitLeftLabel = null;
      this.splitRightLabel = null;
      this.toastEl = null;
      this.resizeObserver = null;
      this.lastTelemetry = null;
      this.active = false;
      this.playerActive = false;
      this.corsWarned = false;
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
      this._lastPointerX = null;
      this._lastPointerY = null;
      this._moveTargets = [];
      this._boundDocMove = null;
      this._boundDocLeave = null;
      this._boundWinBlur = null;
      this._boundVisChange = null;
      this._boundWindowMove = null;
      this._boundWindowUp = null;

      if (!this.host) return;

      const hostStyle = window.getComputedStyle(this.host);
      if (hostStyle.position === 'static') {
        this.host.style.position = 'relative';
      }
      this.host.classList.add('anipure-host', 'lumascale-host');

      if (this.playerRoot && this.playerRoot !== this.host) {
        const rootStyle = window.getComputedStyle(this.playerRoot);
        if (rootStyle.position === 'static') {
          this.playerRoot.style.position = 'relative';
        }
      }

      this._createElements();
      this._bindEvents();
      this.applySettings(currentSettings);
    }

    _createElements() {
      this.canvas = document.createElement('canvas');
      this.canvas.className = 'anipure-canvas lumascale-canvas ls-hidden';
      if (this.video.nextSibling) {
        this.host.insertBefore(this.canvas, this.video.nextSibling);
      } else {
        this.host.appendChild(this.canvas);
      }

      // Overlay controls on player
      const lang = I18n ? I18n.resolveLanguage(currentSettings.language) : 'ru';
      this.controlsEl = document.createElement('div');
      this.controlsEl.className = 'anipure-overlay-controls lumascale-overlay-controls';
      this.controlsEl.innerHTML = `
        <button type="button" class="anipure-pill-btn lumascale-pill-btn" data-act="toggle" title="${I18n ? I18n.t('playerToggleTitle', lang) : 'Включить или выключить улучшение'}">
          <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7">
            <path d="M2 14V2h4M14 2v4M14 2h-4M6 10l8-8"/>
          </svg>
          <span class="ls-toggle-text">${I18n ? I18n.t('playerOff', lang) : 'AniPure: ВЫКЛ'}</span>
        </button>
        <button type="button" class="anipure-pill-btn lumascale-pill-btn ls-hidden" data-act="split" title="${I18n ? I18n.t('playerSplitTitle', lang) : 'Сравнение До / После'}">
          <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6">
            <rect x="2" y="3" width="12" height="10" rx="1.5"/>
            <line x1="8" y1="3" x2="8" y2="13"/>
          </svg>
          <span class="ls-split-text">${I18n ? I18n.t('splitBtn', lang) : 'До / После'}</span>
        </button>
        <button type="button" class="anipure-pill-btn lumascale-pill-btn ls-hidden" data-act="screenshot" title="${I18n ? I18n.t('screenshotTitle', lang, { key: currentSettings.hotkeyScreenshot || 'Alt+S' }) : 'Чистый 4K/2K скриншот'}">
          <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6">
            <path d="M2.5 5.5A1.5 1.5 0 0 1 4 4h1.5l1-1.5h3l1 1.5H12a1.5 1.5 0 0 1 1.5 1.5v6a1.5 1.5 0 0 1-1.5 1.5H4a1.5 1.5 0 0 1-1.5-1.5v-6z"/>
            <circle cx="8" cy="8.5" r="2.5"/>
          </svg>
          <span class="ls-shot-text">${I18n ? I18n.t('screenshotBtn', lang) : 'Снимок'}</span>
        </button>
      `;
      (this.playerRoot || this.host).appendChild(this.controlsEl);

      this.hudEl = document.createElement('div');
      this.hudEl.className = 'anipure-hud lumascale-hud ls-hidden';
      (this.playerRoot || this.host).appendChild(this.hudEl);

      // Draggable split-screen divider (strictly hidden unless splitScreen is ON)
      this.splitHandleEl = document.createElement('div');
      this.splitHandleEl.className = 'anipure-split-handle lumascale-split-handle ls-hidden';
      this.splitHandleEl.innerHTML = `
        <div class="anipure-split-knob lumascale-split-knob">
          <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8">
            <path d="M5 4L2 8l3 4M11 4l3 4-3 4"/>
          </svg>
        </div>
      `;
      this.host.appendChild(this.splitHandleEl);

      this.splitLeftLabel = document.createElement('div');
      this.splitLeftLabel.className = 'anipure-split-label lumascale-split-label ls-hidden';
      this.splitLeftLabel.textContent = I18n ? I18n.t('origLabel', lang) : 'Оригинал 720p';
      this.splitLeftLabel.style.left = '12px';
      this.host.appendChild(this.splitLeftLabel);

      this.splitRightLabel = document.createElement('div');
      this.splitRightLabel.className = 'anipure-split-label lumascale-split-label ls-hidden';
      this.splitRightLabel.textContent = 'AniPure';
      this.splitRightLabel.style.right = '12px';
      this.host.appendChild(this.splitRightLabel);

      // Skip opening / ending button (vertically centered, horizontally on the right)
      const skipSec = currentSettings.skipDuration || 85;
      const skipHotkey = currentSettings.hotkeySkip || 'Alt+X';
      this.skipBtn = document.createElement('button');
      this.skipBtn.className = 'anipure-skip-btn lumascale-skip-btn ls-hidden';
      this.skipBtn.type = 'button';
      this.skipBtn.title = I18n
        ? I18n.t('skipBtnTitle', lang, { sec: skipSec, key: skipHotkey })
        : `Пропустить опенинг / эндинг (${skipSec} сек) [${skipHotkey}]`;

      const skipSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      skipSvg.setAttribute('width', '13');
      skipSvg.setAttribute('height', '13');
      skipSvg.setAttribute('viewBox', '0 0 16 16');
      skipSvg.setAttribute('fill', 'currentColor');
      const skipPath = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      skipPath.setAttribute('d', 'M2 3.5l6 4.5-6 4.5V3.5zm7 0l6 4.5-6 4.5V3.5z');
      skipSvg.appendChild(skipPath);
      this.skipBtn.appendChild(skipSvg);

      const skipTextSpan = document.createElement('span');
      skipTextSpan.className = 'ls-skip-text';
      skipTextSpan.textContent = I18n ? I18n.t('skipBtn', lang, { sec: skipSec }) : `Пропуск (${skipSec} сек)`;
      this.skipBtn.appendChild(skipTextSpan);

      (this.playerRoot || this.host).appendChild(this.skipBtn);

      // OSD Feedback Badge
      this.osdBadge = document.createElement('div');
      this.osdBadge.className = 'anipure-osd-badge lumascale-osd-badge ls-hidden';
      (this.playerRoot || this.host).appendChild(this.osdBadge);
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
          if (!this._isLiveStream() && currentSettings.skipOpEnabled) {
            this.skipBtn.classList.add('ls-visible');
            this._scheduleHideSkip(1000);
          }
        });

        this.skipBtn.addEventListener('mouseenter', (e) => {
          markUserInteraction(this);
          this._updatePointerCoords(e);
          this._isPointerOverSkip = true;
          this._cancelSkipHideTimer();
          if (!this._isLiveStream() && currentSettings.skipOpEnabled) {
            this.skipBtn.classList.add('ls-visible');
          }
        });
        this.skipBtn.addEventListener('mousemove', (e) => {
          markUserInteraction(this);
          this._updatePointerCoords(e);
          e.stopPropagation();
          this._isPointerOverSkip = true;
          this._cancelSkipHideTimer();
          if (!this._isLiveStream() && currentSettings.skipOpEnabled) {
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

      // Sync canvas geometry whenever video resizes or enters fullscreen
      if (typeof ResizeObserver !== 'undefined') {
        this.resizeObserver = new ResizeObserver(() => this._syncGeometry());
        this.resizeObserver.observe(this.video);
        this.resizeObserver.observe(this.host);
        if (this.playerRoot && this.playerRoot !== this.host) {
          this.resizeObserver.observe(this.playerRoot);
        }
      }

      this.video.addEventListener('loadedmetadata', () => {
        this._syncGeometry();
        this._updateSkipAvailability();
      });
      this.video.addEventListener('durationchange', () => {
        this._updateSkipAvailability();
      });
      this.video.addEventListener('emptied', () => {
        this._updateSkipAvailability();
      });
      this.video.addEventListener('play', () => {
        this._syncGeometry();
        this._updateSkipAvailability();
        if (this.active && this.pipeline) this.pipeline.start();
      });
      this.video.addEventListener('seeked', () => {
        if (this.active && this.pipeline) {
          this.pipeline.refreshCurrentFrame();
        }
      });
      this.video.addEventListener('enterpictureinpicture', () => {
        this._forceHideAllOverlays();
      });
      this.video.addEventListener('leavepictureinpicture', () => {
        this._forceHideAllOverlays(true, 600);
        setTimeout(() => this._syncGeometry(), 60);
      });
      this._boundFsChange = () => {
        // Clear stale coordinates & hotspot state across fullscreen layout jumps
        this._forceHideAllOverlays(true, 450);
        setTimeout(() => this._syncGeometry(), 80);
        setTimeout(() => this._syncGeometry(), 250);
      };
      document.addEventListener('fullscreenchange', this._boundFsChange);
      document.addEventListener('webkitfullscreenchange', this._boundFsChange);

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
      const handlePlayerMove = (e) => {
        markUserInteraction(this);
        this._updatePointerCoords(e);
        this._updateCompactMode();

        const root = this._getEffectiveRoot();
        if (!root) return;
        const rect = root.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return;

        // Reconcile stuck hover flags when controls shrink or pointer jumped away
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

        const canSkip = currentSettings.skipOpEnabled && !this._isLiveStream();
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

      const handlePlayerLeave = () => {
        this._lastPointerX = null;
        this._lastPointerY = null;
        this._isPointerOverControls = false;
        this._isPointerInHotspot = false;
        this._isPointerOverSkip = false;
        this._isPointerInSkipHotspot = false;
        this._checkControlsLeave();
        this._checkSkipLeave();
      };

      const targets = new Set([this.playerRoot, this.host].filter(Boolean));
      this._moveTargets = Array.from(targets);
      this._moveTargets.forEach(el => {
        el.addEventListener('mousemove', handlePlayerMove, { passive: true });
        el.addEventListener('pointermove', handlePlayerMove, { passive: true });
        el.addEventListener('mouseleave', handlePlayerLeave, { passive: true });
      });

      // Fallback document-level observer: only runs work when an overlay is visible,
      // catching cases where playerRoot mouseleave was swallowed by site overlays or iframes.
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
      const root = this.playerRoot || this.host;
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
        // In miniplayer / PiP mode, controls live at top-center (leaving top-left expand & top-right close free)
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
      const inControlsZone = (x >= rect.right - 220) &&
                             (x <= rect.right + 10) &&
                             (y >= rect.top - 8) &&
                             (y <= rect.top + 52);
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
        if (this._isPointerOverSkip && !this._isLiveStream()) {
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
      const root = this.playerRoot || this.host;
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

    _updateCompactMode() {
      const root = this._getEffectiveRoot();
      if (!root) return false;
      const rect = root.getBoundingClientRect();
      const isMiniClass = Boolean(
        root.closest && root.closest('.ytp-miniplayer-ui, .ytp-miniplayer, [class*="miniplayer" i], [data-pip="true"]')
      );
      const compact = isMiniClass || (rect.width > 0 && rect.height > 0 && (rect.width <= 540 || rect.height <= 310));
      const ultraCompact = compact && rect.width > 0 && rect.width <= 420;
      this._isCompact = compact;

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
      const skipAllowed = Boolean(currentSettings.skipOpEnabled && !this._isLiveStream());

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
      if (!this.active) {
        this.canvas.classList.add('ls-hidden');
        return;
      }
      const vRect = this.video.getBoundingClientRect();
      const hRect = this.host.getBoundingClientRect();
      if (vRect.width < 80 || vRect.height < 60) {
        this.canvas.classList.add('ls-hidden');
        return;
      }

      // Compute exact rendered video rectangle inside element (respecting aspect ratio letterbox)
      const sw = this.video.videoWidth || vRect.width;
      const sh = this.video.videoHeight || vRect.height;
      const vAspect = sw / sh;
      const boxAspect = vRect.width / vRect.height;

      let drawW = vRect.width;
      let drawH = vRect.height;
      let offsetX = vRect.left - hRect.left;
      let offsetY = vRect.top - hRect.top;

      if (Math.abs(vAspect - boxAspect) > 0.01) {
        if (vAspect > boxAspect) {
          drawH = vRect.width / vAspect;
          offsetY += (vRect.height - drawH) * 0.5;
        } else {
          drawW = vRect.height * vAspect;
          offsetX += (vRect.width - drawW) * 0.5;
        }
      }

      this.canvas.style.left = offsetX + 'px';
      this.canvas.style.top = offsetY + 'px';
      this.canvas.style.width = drawW + 'px';
      this.canvas.style.height = drawH + 'px';
      this._syncSplitHandlePosition();
    }

    _syncSplitHandlePosition() {
      if (!this.splitHandleEl || !this.canvas) return;
      const leftPx = parseFloat(this.canvas.style.left || '0');
      const widthPx = parseFloat(this.canvas.style.width || '0');
      if (!widthPx) return;
      const x = leftPx + widthPx * currentSettings.splitPosition;
      this.splitHandleEl.style.left = x + 'px';
    }

    _showToast(message) {
      if (!this.host) return;
      if (this.toastEl) this.toastEl.remove();
      const el = document.createElement('div');
      el.className = 'anipure-toast lumascale-toast';
      el.textContent = message;
      this.host.appendChild(el);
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
      // In demo / test-bench mode, settings.enabled directly controls playerActive for automated testing
      if (!isExtensionContextValid() && typeof settings.enabled === 'boolean') {
        this.playerActive = Boolean(settings.enabled);
      }
      this._updatePlayerState();
    }

    _updatePlayerState() {
      const allowed = isAllowedOnThisPage(currentSettings);
      const shouldRun = Boolean(this.playerActive && currentSettings.enabled && allowed);
      this.active = shouldRun;

      const lang = I18n ? I18n.resolveLanguage(currentSettings.language) : 'ru';
      this.controlsEl.classList.toggle('ls-hidden', !currentSettings.showPlayerButton);
      const toggleBtn = this.controlsEl.querySelector('[data-act="toggle"]');
      const splitBtn = this.controlsEl.querySelector('[data-act="split"]');
      toggleBtn.classList.toggle('ls-active', shouldRun);
      toggleBtn.title = I18n ? I18n.t('playerToggleTitle', lang) : 'Включить или выключить улучшение';
      toggleBtn.querySelector('.ls-toggle-text').textContent = shouldRun
        ? (I18n ? I18n.t('playerOn', lang) : 'AniPure: ВКЛ')
        : (I18n ? I18n.t('playerOff', lang) : 'AniPure: ВЫКЛ');

      // The Before/After function must NOT appear in the player unless activated in settings first
      const splitAllowed = Boolean(shouldRun && currentSettings.splitScreen);
      splitBtn.classList.toggle('ls-hidden', !splitAllowed);
      splitBtn.classList.toggle('ls-active', splitAllowed);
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

      this.splitLeftLabel.textContent = I18n ? I18n.t('origLabel', lang) : 'Оригинал 720p';
      const modeObj = Config.ENHANCEMENT_MODES[currentSettings.mode];
      this.splitRightLabel.textContent = modeObj ? modeObj.label : 'AniPure';

      if (shouldRun) {
        this._syncGeometry();
        this.canvas.classList.remove('ls-hidden');
        if (!this.pipeline) {
          try {
            this.pipeline = new PipelineClass(this.video, this.canvas, currentSettings, {
              onTelemetry: (t) => {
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
      if (this._isLiveStream()) return false;

      const now = Date.now();
      if (now - lastSkipTimestamp < 400) {
        return false;
      }

      const sec = typeof currentSettings.skipDuration === 'number' ? currentSettings.skipDuration : 85;
      const current = this.video.currentTime;
      const duration = Number.isFinite(this.video.duration) && this.video.duration > 0
        ? this.video.duration
        : Infinity;

      // Safe seek: never exceed duration, leave 0.5s if near the end, and never rewind backwards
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

      const osdSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      osdSvg.setAttribute('width', '18');
      osdSvg.setAttribute('height', '18');
      osdSvg.setAttribute('viewBox', '0 0 16 16');
      osdSvg.setAttribute('fill', 'currentColor');
      const osdPath = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      osdPath.setAttribute('d', 'M2 3.5l6 4.5-6 4.5V3.5zm7 0l6 4.5-6 4.5V3.5z');
      osdSvg.appendChild(osdPath);
      this.osdBadge.appendChild(osdSvg);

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
      if (this._boundDocMove) document.removeEventListener('pointermove', this._boundDocMove);
      if (this._boundDocLeave) document.removeEventListener('mouseleave', this._boundDocLeave);
      if (this._boundWinBlur) window.removeEventListener('blur', this._boundWinBlur);
      if (this._boundVisChange) document.removeEventListener('visibilitychange', this._boundVisChange);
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
      if (!attachedVideos.has(v)) {
        const rect = v.getBoundingClientRect();
        // Attach once video has reasonable player size or metadata
        if (rect.width >= 120 || v.videoWidth >= 120 || v.readyState >= 1) {
          attachedVideos.set(v, new VideoEnhancerController(v));
        } else {
          v.addEventListener('loadedmetadata', () => {
            if (!attachedVideos.has(v)) {
              attachedVideos.set(v, new VideoEnhancerController(v));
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
        chrome.storage.local.set({
          anipureSettings: updated,
          lumascaleSettings: updated
        });
      }
      chrome.runtime.sendMessage({ type: 'BROADCAST_SETTINGS', settings: updated }).catch(() => {});
    } catch (_) {
      // Extension was reloaded while this tab remained open — ignore cleanly
    }
  }

  // Load initial settings
  if (isExtensionContextValid() && chrome.storage && chrome.storage.local) {
    try {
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
          for (const ctrl of attachedVideos.values()) {
            if (ctrl.lastTelemetry) {
              best = ctrl.lastTelemetry;
              break;
            } else if (ctrl.pipeline) {
              best = ctrl.pipeline.getTelemetry();
              break;
            }
          }
          sendResponse({
            videoCount: attachedVideos.size,
            telemetry: best,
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
          if (ctrl.pipeline) return ctrl.pipeline.getTelemetry();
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
      return false; // Debounce rapid / double triggers
    }

    const candidates = [];

    // 1. If user recently interacted with a controller and its video is valid and not ended
    if (lastInteractedCtrl && attachedVideos.has(lastInteractedCtrl.video)) {
      const v = lastInteractedCtrl.video;
      if (document.contains(v) && v.isConnected && !v.ended && (v.readyState >= 1 || v.srcObject || !v.paused)) {
        candidates.push(lastInteractedCtrl);
      }
    }

    // 2. Currently playing videos (not ended), prioritizing audible then largest screen area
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

    // 3. Fallback: other attached videos (not ended) with active pipeline or largest visible area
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

    // Try candidates in order: first successful seek handles the request
    for (const ctrl of candidates) {
      if (ctrl.skipOpening()) {
        lastInteractedCtrl = ctrl;
        return true;
      }
    }
    return false;
  }

  window.addEventListener('message', (e) => {
    // In extension mode, frame/tab messaging is handled via chrome.runtime, never untrusted postMessage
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
    if (e.code && e.code.startsWith('Key')) {
      return e.code.slice(3).toUpperCase();
    }
    if (e.code && e.code.startsWith('Digit')) {
      return e.code.slice(5);
    }
    if (e.code && e.code.startsWith('F') && /^F\d+$/.test(e.code)) {
      return e.code;
    }
    if (e.code === 'Space' || e.key === ' ') {
      return 'Space';
    }
    const raw = (e.key || '').toLowerCase();
    if (CYRILLIC_KEY_MAP[raw]) {
      return CYRILLIC_KEY_MAP[raw];
    }
    if (e.key && e.key.length === 1) {
      return e.key.toUpperCase();
    }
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
    if (e.repeat) return; // Prevent repeated seeks or rapid firing when key is held down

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
        // Standalone test/demo page mode
        try {
          for (let i = 0; i < window.frames.length; i++) {
            try {
              window.frames[i].postMessage({ type: 'ANIPURE_EXECUTE_SCREENSHOT' }, '*');
            } catch (_) {}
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
        // Standalone test/demo page mode
        try {
          for (let i = 0; i < window.frames.length; i++) {
            try {
              window.frames[i].postMessage({ type: 'ANIPURE_EXECUTE_SKIP_OP' }, '*');
            } catch (_) {}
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
    const onlyOwnUi = mutations.every((m) => {
      const t = m.target;
      return t && t.closest && t.closest('.anipure-overlay-controls, .anipure-skip-btn, .anipure-osd-badge, .anipure-hud, .anipure-toast');
    });
    if (onlyOwnUi || moPendingTimer) return;
    moPendingTimer = setTimeout(() => {
      moPendingTimer = null;
      scanAndAttach();
    }, 120);
  });
  mo.observe(document.documentElement || document.body, { childList: true, subtree: true });
  const scanTimer = setInterval(() => {
    if (typeof chrome !== 'undefined' && chrome.runtime && !isExtensionContextValid()) {
      clearInterval(scanTimer);
      mo.disconnect();
      return;
    }
    scanAndAttach();
  }, 2500);
})();
