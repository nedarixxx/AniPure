(function () {
  'use strict';

  const Config = window.AniPureConfig || window.LumaScaleConfig;
  const I18n = window.AniPureI18n || window.LumaScaleI18n;
  const hasChrome = typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local;

  // Keep committed storage snapshot strictly separate from pending optimistic patches
  let committedSettings = Config.mergeSettings(null);
  let settings = committedSettings;
  let activeTab = null;

  const els = {
    html: document.documentElement,
    themeToggleBtn: document.getElementById('themeToggleBtn'),
    powerToggleBtn: document.getElementById('powerToggleBtn'),
    powerText: document.getElementById('powerText'),
    telemetryDot: document.getElementById('telemetryDot'),
    telemetryText: document.getElementById('telemetryText'),
    quickSplitBtn: document.getElementById('quickSplitBtn'),
    tabBtns: document.querySelectorAll('.tab-btn'),
    tabPanes: document.querySelectorAll('.tab-pane'),
    mainContent: document.getElementById('mainContent'),
    gpuBadge: document.getElementById('gpuBadge'),
    tierRail: document.getElementById('tierRail'),
    tierHint: document.getElementById('tierHint'),
    modeList: document.getElementById('modeList'),
    modeCustomBadge: document.getElementById('modeCustomBadge'),
    resRail: document.getElementById('resRail'),
    interpRail: document.getElementById('interpRail'),
    colorGrid: document.getElementById('colorGrid'),
    colorProfileDesc: document.getElementById('colorProfileDesc'),
    optShowPlayerButton: document.getElementById('optShowPlayerButton'),
    optSplitScreen: document.getElementById('optSplitScreen'),
    optAntiFlash: document.getElementById('optAntiFlash'),
    optHud: document.getElementById('optHud'),
    optThrottle: document.getElementById('optThrottle'),
    optAutoEnable: document.getElementById('optAutoEnable'),
    checkBlackFix: document.getElementById('checkBlackFix'),
    resetSlidersBtn: document.getElementById('resetSlidersBtn'),
    rangeCas: document.getElementById('rangeCas'),
    rangeLine: document.getElementById('rangeLine'),
    rangeDering: document.getElementById('rangeDering'),
    rangeVibrance: document.getElementById('rangeVibrance'),
    rangeVignette: document.getElementById('rangeVignette'),
    valCas: document.getElementById('valCas'),
    valLine: document.getElementById('valLine'),
    valDering: document.getElementById('valDering'),
    valVibrance: document.getElementById('valVibrance'),
    valVignette: document.getElementById('valVignette'),
    langRail: document.getElementById('langRail'),
    hotkeyScreenshotInput: document.getElementById('hotkeyScreenshotInput'),
    resetHotkeyBtn: document.getElementById('resetHotkeyBtn'),
    hotkeyHint: document.getElementById('hotkeyHint'),
    checkSkipOp: document.getElementById('checkSkipOp'),
    skipOpDetails: document.getElementById('skipOpDetails'),
    rangeSkipDuration: document.getElementById('rangeSkipDuration'),
    valSkipDuration: document.getElementById('valSkipDuration'),
    hotkeySkipInput: document.getElementById('hotkeySkipInput'),
    resetHotkeySkipBtn: document.getElementById('resetHotkeySkipBtn'),
    hotkeySkipHint: document.getElementById('hotkeySkipHint'),
    wlModeRail: document.getElementById('wlModeRail'),
    currentSiteHost: document.getElementById('currentSiteHost'),
    wlAddDomain: document.getElementById('wlAddDomain'),
    wlAddPage: document.getElementById('wlAddPage'),
    wlAddPath: document.getElementById('wlAddPath'),
    wlStatus: document.getElementById('wlStatus'),
    wlList: document.getElementById('wlList'),
    gpuSummaryLine: document.getElementById('gpuSummaryLine'),
    openSettingsBtn: document.getElementById('openSettingsBtn')
  };

  let persistQueue = Promise.resolve();
  const pendingPatches = [];
  let sliderDebounceTimer = null;
  let pendingSliderPatch = null;

  function applyPatch(base, patch) {
    if (!patch) return base;
    return Config.mergeSettings({
      ...base,
      ...patch,
      customParams: {
        ...(base.customParams || {}),
        ...(patch.customParams || {})
      }
    });
  }

  function mergePatchObjects(a, b) {
    if (!a) return b;
    if (!b) return a;
    const merged = { ...a, ...b };
    if (a.customParams || b.customParams) {
      merged.customParams = {
        ...(a.customParams || {}),
        ...(b.customParams || {})
      };
    }
    return merged;
  }

  function recomputeOptimisticSettings() {
    let acc = committedSettings;
    for (let i = 0; i < pendingPatches.length; i++) {
      acc = applyPatch(acc, pendingPatches[i]);
    }
    if (pendingSliderPatch) {
      acc = applyPatch(acc, pendingSliderPatch);
    }
    settings = acc;
    return settings;
  }

  function setSliderTrackFill(input) {
    if (!input) return;
    const min = Number(input.min || 0);
    const max = Number(input.max || 100);
    const val = Number(input.value || 0);
    const pct = max > min ? Math.max(0, Math.min(100, ((val - min) / (max - min)) * 100)) : 0;
    input.style.setProperty('--pct', pct.toFixed(1) + '%');
  }

  function enqueueCommit(patch) {
    pendingPatches.push(patch);
    recomputeOptimisticSettings();

    if (hasChrome) {
      persistQueue = persistQueue.then(() => new Promise((resolve) => {
        chrome.storage.local.get(['anipureSettings', 'lumascaleSettings'], (res) => {
          const stored = (res && (res.anipureSettings || res.lumascaleSettings)) || committedSettings;
          const next = applyPatch(stored, patch);
          chrome.storage.local.set({ anipureSettings: next }, () => {
            committedSettings = next;
            const idx = pendingPatches.indexOf(patch);
            if (idx !== -1) pendingPatches.splice(idx, 1);
            recomputeOptimisticSettings();
            chrome.runtime.sendMessage({ type: 'BROADCAST_SETTINGS', settings: next }).catch(() => {});
            resolve();
          });
        });
      })).catch(() => {
        const idx = pendingPatches.indexOf(patch);
        if (idx !== -1) pendingPatches.splice(idx, 1);
        recomputeOptimisticSettings();
      });
    } else {
      let stored = {};
      try {
        stored = JSON.parse(localStorage.getItem('anipureSettings') || '{}');
      } catch (_) {}
      const next = applyPatch(stored, patch);
      committedSettings = next;
      const idx = pendingPatches.indexOf(patch);
      if (idx !== -1) pendingPatches.splice(idx, 1);
      recomputeOptimisticSettings();
      try {
        localStorage.setItem('anipureSettings', JSON.stringify(next));
      } catch (_) {}
    }
  }

  function flushPendingSliderNow() {
    if (sliderDebounceTimer) {
      clearTimeout(sliderDebounceTimer);
      sliderDebounceTimer = null;
    }
    if (pendingSliderPatch) {
      const toCommit = pendingSliderPatch;
      pendingSliderPatch = null;
      enqueueCommit(toCommit);
    }
  }

  function persist(patch) {
    if (sliderDebounceTimer) {
      clearTimeout(sliderDebounceTimer);
      sliderDebounceTimer = null;
    }
    if (pendingSliderPatch) {
      patch = mergePatchObjects(pendingSliderPatch, patch);
      pendingSliderPatch = null;
    }
    enqueueCommit(patch);
    renderUI();
  }

  function persistSliderDebounced(patch) {
    pendingSliderPatch = mergePatchObjects(pendingSliderPatch, patch);
    recomputeOptimisticSettings();
    renderUI();
    if (sliderDebounceTimer) clearTimeout(sliderDebounceTimer);
    sliderDebounceTimer = setTimeout(() => {
      sliderDebounceTimer = null;
      flushPendingSliderNow();
    }, 100);
  }

  function applyTheme(theme) {
    const t = theme === 'light' ? 'light' : 'amoled';
    els.html.setAttribute('data-theme', t);
    const lang = I18n ? I18n.resolveLanguage(settings.language) : 'ru';
    els.themeToggleBtn.textContent = t === 'amoled'
      ? (I18n ? I18n.t('themeLight', lang) : 'Светлая')
      : (I18n ? I18n.t('themeAmoled', lang) : 'AMOLED');
  }

  function clearHotkeyConflict(hintEl, i18nKey, fallbackRu, fallbackEn) {
    if (!hintEl) return;
    hintEl.classList.remove('is-error');
    const lang = I18n ? I18n.resolveLanguage(settings.language) : 'ru';
    hintEl.textContent = I18n ? I18n.t(i18nKey, lang) : (lang === 'ru' ? fallbackRu : fallbackEn);
  }

  function renderUI() {
    const lang = I18n ? I18n.resolveLanguage(settings.language) : 'ru';
    if (I18n && typeof I18n.applyTranslations === 'function') {
      I18n.applyTranslations(document, lang);
    }

    applyTheme(settings.theme);

    // Master power
    els.powerToggleBtn.classList.toggle('on', settings.enabled);
    els.powerToggleBtn.setAttribute('aria-pressed', String(Boolean(settings.enabled)));
    els.powerText.textContent = settings.enabled
      ? (I18n ? I18n.t('powerOn', lang) : 'ВКЛ')
      : (I18n ? I18n.t('powerOff', lang) : 'ВЫКЛ');
    els.mainContent.classList.toggle('dimmed', !settings.enabled);
    const splitOn = Boolean(settings.enabled && settings.splitScreen);
    els.quickSplitBtn.classList.toggle('active', splitOn);
    els.quickSplitBtn.setAttribute('aria-pressed', String(splitOn));

    // Tier rail
    els.tierRail.querySelectorAll('.seg-btn').forEach(btn => {
      const isAct = btn.dataset.tier === settings.tier;
      btn.classList.toggle('active', isAct);
      btn.setAttribute('aria-pressed', String(isAct));
    });
    els.tierHint.textContent = I18n ? I18n.t('tierHint_' + settings.tier, lang) : '';

    if (settings.gpuProfile && settings.gpuProfile.recommendedTier) {
      const recTier = settings.gpuProfile.recommendedTier;
      const recLabel = I18n ? I18n.t('tier_' + recTier, lang) : recTier;
      const recPrefix = lang === 'ru' ? 'Реком.: ' : 'Rec.: ';
      els.gpuBadge.textContent = recPrefix + recLabel;
      els.gpuSummaryLine.textContent = `${settings.gpuProfile.renderer || 'WebGL2'} · ${recPrefix}${recLabel}`;
    } else {
      els.gpuBadge.textContent = '';
      els.gpuSummaryLine.textContent = I18n ? I18n.t('gpuNotTested', lang) : 'Тест видеокарты ещё не запускался';
    }

    // Mode radio cards + custom mode pill indicator
    els.modeList.querySelectorAll('.mode-item').forEach(btn => {
      const isAct = btn.dataset.mode === settings.mode;
      btn.classList.toggle('active', isAct);
      btn.setAttribute('aria-pressed', String(isAct));
    });
    if (els.modeCustomBadge) {
      const isCustom = settings.mode === 'custom';
      els.modeCustomBadge.hidden = !isCustom;
      if (isCustom) {
        els.modeCustomBadge.textContent = I18n ? I18n.t('modeCustomPill', lang) : (lang === 'ru' ? 'Ручная настройка' : 'Custom sliders');
      }
    }

    // Resolution & Interpolation rails
    els.resRail.querySelectorAll('.seg-btn').forEach(btn => {
      const isAct = btn.dataset.res === settings.resolution;
      btn.classList.toggle('active', isAct);
      btn.setAttribute('aria-pressed', String(isAct));
    });
    els.interpRail.querySelectorAll('.seg-btn').forEach(btn => {
      const isAct = btn.dataset.interp === settings.interpolation;
      btn.classList.toggle('active', isAct);
      btn.setAttribute('aria-pressed', String(isAct));
    });

    // Tab 2 Color Profiles & Sliders
    els.colorGrid.querySelectorAll('.color-pill').forEach(btn => {
      const isAct = btn.dataset.color === settings.colorProfile;
      btn.classList.toggle('active', isAct);
      btn.setAttribute('aria-pressed', String(isAct));
    });
    const cpKey = 'cp_' + (settings.colorProfile === 'warm_night' ? 'warm' : settings.colorProfile) + '_desc';
    els.colorProfileDesc.textContent = I18n ? I18n.t(cpKey, lang) : '';

    if (els.optShowPlayerButton) {
      els.optShowPlayerButton.checked = settings.showPlayerButton !== false;
    }
    if (els.optSplitScreen) {
      els.optSplitScreen.checked = Boolean(settings.splitScreen);
    }
    if (els.optAutoEnable) {
      els.optAutoEnable.checked = Boolean(settings.autoEnable);
    }
    els.optAntiFlash.checked = settings.antiFlash;
    els.optHud.checked = settings.showHud;
    els.optThrottle.checked = settings.autoThrottle;

    const activeParams = settings.mode === 'custom'
      ? settings.customParams
      : ((Config.ENHANCEMENT_MODES[settings.mode] || {}).params || settings.customParams);

    const casPct = Math.round((activeParams.casStrength || 0) * 100);
    const linePct = Math.round((activeParams.lineEnhance || 0) * 100);
    const deringPct = Math.round((activeParams.deringStrength || 0) * 100);
    const vibPct = Math.round((activeParams.vibrance || 0) * 100);

    els.rangeCas.value = casPct;
    els.valCas.textContent = casPct + '%';
    setSliderTrackFill(els.rangeCas);

    els.rangeLine.value = linePct;
    els.valLine.textContent = linePct + '%';
    setSliderTrackFill(els.rangeLine);

    els.rangeDering.value = deringPct;
    els.valDering.textContent = deringPct + '%';
    setSliderTrackFill(els.rangeDering);

    els.rangeVibrance.value = vibPct;
    els.valVibrance.textContent = (vibPct > 0 ? '+' : '') + vibPct + '%';
    setSliderTrackFill(els.rangeVibrance);

    const vigPct = Math.round((settings.vignette || 0) * 100);
    if (els.rangeVignette) {
      els.rangeVignette.value = vigPct;
      setSliderTrackFill(els.rangeVignette);
    }
    if (els.valVignette) els.valVignette.textContent = vigPct + '%';
    els.checkBlackFix.checked = Boolean(activeParams.blackLevelFix);

    // Tab 3 Language selector
    if (els.langRail) {
      els.langRail.querySelectorAll('.seg-btn').forEach(btn => {
        const isAct = btn.dataset.lang === (settings.language || 'auto');
        btn.classList.toggle('active', isAct);
        btn.setAttribute('aria-pressed', String(isAct));
      });
    }

    if (els.hotkeyScreenshotInput && !els.hotkeyScreenshotInput.classList.contains('recording')) {
      els.hotkeyScreenshotInput.value = settings.hotkeyScreenshot || 'Alt+S';
    }

    // Tab 3 Skip Opening / Ending
    if (els.checkSkipOp) {
      els.checkSkipOp.checked = Boolean(settings.skipOpEnabled);
    }
    if (els.skipOpDetails) {
      els.skipOpDetails.style.display = settings.skipOpEnabled ? 'flex' : 'none';
    }
    const skipSecVal = settings.skipDuration || 85;
    if (els.rangeSkipDuration) {
      els.rangeSkipDuration.value = skipSecVal;
      setSliderTrackFill(els.rangeSkipDuration);
    }
    if (els.valSkipDuration) {
      els.valSkipDuration.textContent = I18n
        ? I18n.t('skipDurationVal', lang, { sec: skipSecVal })
        : (`${skipSecVal} ${lang === 'ru' ? 'сек' : 'sec'}`);
    }
    if (els.hotkeySkipInput && !els.hotkeySkipInput.classList.contains('recording')) {
      els.hotkeySkipInput.value = settings.hotkeySkip || 'Alt+X';
    }

    // Tab 3 Whitelist
    els.wlModeRail.querySelectorAll('.seg-btn').forEach(btn => {
      const isOnly = btn.dataset.wl === 'only';
      const isAct = settings.whitelistEnabled === isOnly;
      btn.classList.toggle('active', isAct);
      btn.setAttribute('aria-pressed', String(isAct));
    });

    if (activeTab && activeTab.url) {
      try {
        els.currentSiteHost.textContent = new URL(activeTab.url).hostname || activeTab.url;
      } catch (_) {
        els.currentSiteHost.textContent = lang === 'ru' ? 'Служебная вкладка' : 'Internal Tab';
      }
    }

    renderWhitelistRows();
  }

  function renderWhitelistRows() {
    const lang = I18n ? I18n.resolveLanguage(settings.language) : 'ru';
    while (els.wlList.firstChild) els.wlList.removeChild(els.wlList.firstChild);
    if (!settings.whitelist || settings.whitelist.length === 0) {
      if (!els.wlStatus.dataset.pinnedMsg) {
        els.wlStatus.textContent = settings.whitelistEnabled
          ? (lang === 'ru' ? 'Список пуст — добавьте сайт выше' : 'The whitelist is empty — add a site above')
          : (lang === 'ru' ? 'Сейчас работает на всех сайтах' : 'Currently active on all websites');
      }
      return;
    }

    if (!els.wlStatus.dataset.pinnedMsg) {
      els.wlStatus.textContent = lang === 'ru'
        ? `Сохранено правил: ${settings.whitelist.length}`
        : `Saved rules: ${settings.whitelist.length}`;
    }

    settings.whitelist.forEach((item, idx) => {
      const row = document.createElement('div');
      row.className = 'wl-row';

      const textSpan = document.createElement('span');
      textSpan.className = 'wl-row-text';
      textSpan.textContent = item.value;
      row.appendChild(textSpan);

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'wl-del';
      delBtn.title = lang === 'ru' ? 'Удалить' : 'Delete';
      delBtn.setAttribute('aria-label', delBtn.title);
      delBtn.textContent = '×';
      delBtn.addEventListener('click', () => {
        persist({ whitelist: settings.whitelist.filter((_, i) => i !== idx) });
      });
      row.appendChild(delBtn);

      els.wlList.appendChild(row);
    });
  }

  function addWhitelist(type) {
    const lang = I18n ? I18n.resolveLanguage(settings.language) : 'ru';
    const url = activeTab && activeTab.url ? activeTab.url : window.location.href;
    const entry = Config.extractWhitelistEntry(url, type);
    if (!entry) {
      showWlNote(lang === 'ru' ? 'Невозможно добавить служебную вкладку' : 'Cannot add internal browser tab');
      return;
    }
    if (settings.whitelist.some(w => w.type === entry.type && w.value === entry.value)) {
      showWlNote((lang === 'ru' ? 'Уже в списке: ' : 'Already in whitelist: ') + entry.value);
      return;
    }
    persist({ whitelistEnabled: true, whitelist: [...settings.whitelist, entry] });
    showWlNote((lang === 'ru' ? 'Добавлено: ' : 'Added: ') + entry.value);
  }

  function showWlNote(text) {
    els.wlStatus.textContent = text;
    els.wlStatus.dataset.pinnedMsg = '1';
    setTimeout(() => {
      delete els.wlStatus.dataset.pinnedMsg;
      renderWhitelistRows();
    }, 2200);
  }

  function extractRecordedCombo(e) {
    const parts = [];
    if (e.ctrlKey) parts.push('Ctrl');
    if (e.altKey) parts.push('Alt');
    if (e.shiftKey) parts.push('Shift');
    if (e.metaKey) parts.push('Meta');

    let k = '';
    if (e.code && e.code.startsWith('Key')) {
      k = e.code.slice(3).toUpperCase();
    } else if (e.code && e.code.startsWith('Digit')) {
      k = e.code.slice(5);
    } else if (e.code && e.code.startsWith('F') && /^F\d+$/.test(e.code)) {
      k = e.code;
    } else if (e.code === 'Space' || e.key === ' ') {
      k = 'Space';
    } else {
      const cyr = {
        'й':'Q','ц':'W','у':'E','к':'R','е':'T','н':'Y','г':'U','ш':'I','щ':'O','з':'P',
        'ф':'A','ы':'S','в':'D','а':'F','п':'G','р':'H','о':'J','л':'K','д':'L',
        'я':'Z','ч':'X','с':'C','м':'V','и':'B','т':'N','ь':'M'
      };
      const raw = (e.key || '').toLowerCase();
      k = cyr[raw] || (e.key && e.key.length === 1 ? e.key.toUpperCase() : e.key);
    }

    if (!k || ['Control', 'Alt', 'Shift', 'Meta'].includes(k)) return null;
    parts.push(k);
    return parts.join('+');
  }

  function bindEvents() {
    // Tabs
    els.tabBtns.forEach(btn => {
      btn.addEventListener('click', () => {
        const target = btn.dataset.tab;
        els.tabBtns.forEach(b => {
          const isAct = b === btn;
          b.classList.toggle('active', isAct);
          b.setAttribute('aria-selected', String(isAct));
        });
        els.tabPanes.forEach(p => p.classList.toggle('active', p.id === 'tab-' + target));
      });
    });

    els.themeToggleBtn.addEventListener('click', () => {
      persist({ theme: settings.theme === 'amoled' ? 'light' : 'amoled' });
    });

    els.powerToggleBtn.addEventListener('click', () => {
      persist({ enabled: !settings.enabled });
    });

    els.quickSplitBtn.addEventListener('click', () => {
      persist({ splitScreen: !settings.splitScreen });
    });

    // Tier rail
    els.tierRail.querySelectorAll('.seg-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const tierId = btn.dataset.tier;
        const tier = Config.PERFORMANCE_TIERS[tierId];
        const patch = { tier: tierId };
        if (tier && settings.mode !== 'custom' && tier.defaultMode) {
          patch.mode = tier.defaultMode;
          const m = Config.ENHANCEMENT_MODES[tier.defaultMode];
          if (m && m.params) patch.customParams = { ...m.params };
        }
        if (tier && !tier.allowInterpolation && settings.interpolation !== 'off') {
          patch.interpolation = 'off';
        }
        persist(patch);
      });
    });

    // Mode radio list
    els.modeList.querySelectorAll('.mode-item').forEach(btn => {
      btn.addEventListener('click', () => {
        const m = btn.dataset.mode;
        const modeObj = Config.ENHANCEMENT_MODES[m];
        persist({
          mode: m,
          customParams: modeObj && modeObj.params ? { ...modeObj.params } : settings.customParams
        });
      });
    });

    // Resolution & Interpolation rails
    els.resRail.querySelectorAll('.seg-btn').forEach(btn => {
      btn.addEventListener('click', () => persist({ resolution: btn.dataset.res }));
    });
    els.interpRail.querySelectorAll('.seg-btn').forEach(btn => {
      btn.addEventListener('click', () => persist({ interpolation: btn.dataset.interp }));
    });

    // Tab 2 Color Profiles & Options
    els.colorGrid.querySelectorAll('.color-pill').forEach(btn => {
      btn.addEventListener('click', () => {
        persist({ colorProfile: btn.dataset.color });
      });
    });

    if (els.optShowPlayerButton) {
      els.optShowPlayerButton.addEventListener('change', () => persist({ showPlayerButton: els.optShowPlayerButton.checked }));
    }
    if (els.optSplitScreen) {
      els.optSplitScreen.addEventListener('change', () => persist({ splitScreen: els.optSplitScreen.checked }));
    }
    if (els.optAutoEnable) {
      els.optAutoEnable.addEventListener('change', () => persist({ autoEnable: els.optAutoEnable.checked }));
    }
    els.optAntiFlash.addEventListener('change', () => persist({ antiFlash: els.optAntiFlash.checked }));
    els.optHud.addEventListener('change', () => persist({ showHud: els.optHud.checked }));
    els.optThrottle.addEventListener('change', () => persist({ autoThrottle: els.optThrottle.checked }));

    const buildSliderPatch = (el, key, scale) => {
      const base = settings.mode === 'custom'
        ? settings.customParams
        : ((Config.ENHANCEMENT_MODES[settings.mode] || {}).params || settings.customParams);
      return {
        mode: 'custom',
        customParams: { ...base, [key]: Number(el.value) / scale }
      };
    };

    const bindSlider = (el, key, scale) => {
      el.addEventListener('input', () => {
        persistSliderDebounced(buildSliderPatch(el, key, scale));
      });
      // Immediate commit on pointer/keyboard release so closing popup never drops the value
      el.addEventListener('change', () => {
        persist(buildSliderPatch(el, key, scale));
      });
    };

    bindSlider(els.rangeCas, 'casStrength', 100);
    bindSlider(els.rangeLine, 'lineEnhance', 100);
    bindSlider(els.rangeDering, 'deringStrength', 100);
    bindSlider(els.rangeVibrance, 'vibrance', 100);

    if (els.rangeVignette) {
      els.rangeVignette.addEventListener('input', () => {
        persistSliderDebounced({ vignette: Number(els.rangeVignette.value) / 100 });
      });
      els.rangeVignette.addEventListener('change', () => {
        persist({ vignette: Number(els.rangeVignette.value) / 100 });
      });
    }

    // Flush any pending debounced slider change if popup is about to close
    window.addEventListener('pagehide', flushPendingSliderNow);
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) flushPendingSliderNow();
    });

    els.checkBlackFix.addEventListener('change', () => {
      const base = settings.mode === 'custom'
        ? settings.customParams
        : ((Config.ENHANCEMENT_MODES[settings.mode] || {}).params || settings.customParams);
      persist({
        mode: 'custom',
        customParams: { ...base, blackLevelFix: els.checkBlackFix.checked }
      });
    });

    els.resetSlidersBtn.addEventListener('click', () => {
      const tier = Config.PERFORMANCE_TIERS[settings.tier] || Config.PERFORMANCE_TIERS.ultra;
      const defMode = tier.defaultMode || 'mode_gan';
      const m = Config.ENHANCEMENT_MODES[defMode];
      persist({
        mode: defMode,
        colorProfile: 'bluray',
        antiFlash: false,
        vignette: 0.0,
        customParams: m && m.params ? { ...m.params } : Config.DEFAULT_SETTINGS.customParams
      });
    });

    // Tab 3 Language Rail
    if (els.langRail) {
      els.langRail.querySelectorAll('.seg-btn').forEach(btn => {
        btn.addEventListener('click', () => {
          persist({ language: btn.dataset.lang });
        });
      });
    }

    // Tab 3 Screenshot Hotkey Recorder
    if (els.hotkeyScreenshotInput) {
      els.hotkeyScreenshotInput.addEventListener('focus', () => {
        const lang = I18n ? I18n.resolveLanguage(settings.language) : 'ru';
        els.hotkeyScreenshotInput.classList.add('recording');
        els.hotkeyScreenshotInput.value = I18n ? I18n.t('hotkeyListening', lang) : 'Нажмите комбинацию...';
      });

      els.hotkeyScreenshotInput.addEventListener('blur', () => {
        els.hotkeyScreenshotInput.classList.remove('recording');
        els.hotkeyScreenshotInput.value = settings.hotkeyScreenshot || 'Alt+S';
      });

      els.hotkeyScreenshotInput.addEventListener('keydown', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const combo = extractRecordedCombo(e);
        if (!combo) return;
        if (combo.toLowerCase() === (settings.hotkeySkip || 'Alt+X').toLowerCase()) {
          const lang = I18n ? I18n.resolveLanguage(settings.language) : 'ru';
          if (els.hotkeyHint) {
            els.hotkeyHint.classList.add('is-error');
            els.hotkeyHint.textContent = lang === 'ru'
              ? 'Конфликт: эта комбинация уже назначена на пропуск опенинга!'
              : 'Conflict: combination already assigned to skip opening!';
          }
          els.hotkeyScreenshotInput.blur();
          return;
        }
        clearHotkeyConflict(els.hotkeyHint, 'hotkeyHint',
          'Кликните и нажмите нужные клавиши (по умолчанию Alt+S)',
          'Click and press keys to customize (default: Alt+S)');
        persist({ hotkeyScreenshot: combo });
        els.hotkeyScreenshotInput.value = combo;
        els.hotkeyScreenshotInput.blur();
      });
    }

    if (els.resetHotkeyBtn) {
      els.resetHotkeyBtn.addEventListener('click', () => {
        if ((settings.hotkeySkip || '').toLowerCase() === 'alt+s') {
          const lang = I18n ? I18n.resolveLanguage(settings.language) : 'ru';
          if (els.hotkeyHint) {
            els.hotkeyHint.classList.add('is-error');
            els.hotkeyHint.textContent = lang === 'ru'
              ? 'Конфликт: Alt+S уже назначен на пропуск опенинга!'
              : 'Conflict: Alt+S is already assigned to skip opening!';
          }
          return;
        }
        clearHotkeyConflict(els.hotkeyHint, 'hotkeyHint',
          'Кликните и нажмите нужные клавиши (по умолчанию Alt+S)',
          'Click and press keys to customize (default: Alt+S)');
        persist({ hotkeyScreenshot: 'Alt+S' });
      });
    }

    // Tab 3 Skip Opening / Ending listeners
    if (els.checkSkipOp) {
      els.checkSkipOp.addEventListener('change', () => {
        persist({ skipOpEnabled: els.checkSkipOp.checked });
      });
    }

    if (els.rangeSkipDuration) {
      els.rangeSkipDuration.addEventListener('input', () => {
        const val = Number(els.rangeSkipDuration.value);
        setSliderTrackFill(els.rangeSkipDuration);
        const lang = I18n ? I18n.resolveLanguage(settings.language) : 'ru';
        if (els.valSkipDuration) {
          els.valSkipDuration.textContent = I18n
            ? I18n.t('skipDurationVal', lang, { sec: val })
            : (`${val} ${lang === 'ru' ? 'сек' : 'sec'}`);
        }
      });
      els.rangeSkipDuration.addEventListener('change', () => {
        persist({ skipDuration: Number(els.rangeSkipDuration.value) });
      });
    }

    if (els.hotkeySkipInput) {
      els.hotkeySkipInput.addEventListener('focus', () => {
        const lang = I18n ? I18n.resolveLanguage(settings.language) : 'ru';
        els.hotkeySkipInput.classList.add('recording');
        els.hotkeySkipInput.value = I18n ? I18n.t('hotkeyListening', lang) : 'Нажмите комбинацию...';
      });

      els.hotkeySkipInput.addEventListener('blur', () => {
        els.hotkeySkipInput.classList.remove('recording');
        els.hotkeySkipInput.value = settings.hotkeySkip || 'Alt+X';
      });

      els.hotkeySkipInput.addEventListener('keydown', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const combo = extractRecordedCombo(e);
        if (!combo) return;
        if (combo.toLowerCase() === (settings.hotkeyScreenshot || 'Alt+S').toLowerCase()) {
          const lang = I18n ? I18n.resolveLanguage(settings.language) : 'ru';
          if (els.hotkeySkipHint) {
            els.hotkeySkipHint.classList.add('is-error');
            els.hotkeySkipHint.textContent = lang === 'ru'
              ? 'Конфликт: эта комбинация уже назначена на скриншот!'
              : 'Conflict: combination already assigned to screenshot!';
          }
          els.hotkeySkipInput.blur();
          return;
        }
        clearHotkeyConflict(els.hotkeySkipHint, 'hotkeySkipHint',
          'Кликните и нажмите нужные клавиши (по умолчанию Alt+X)',
          'Click and press keys (default: Alt+X)');
        persist({ hotkeySkip: combo });
        els.hotkeySkipInput.value = combo;
        els.hotkeySkipInput.blur();
      });
    }

    if (els.resetHotkeySkipBtn) {
      els.resetHotkeySkipBtn.addEventListener('click', () => {
        if ((settings.hotkeyScreenshot || '').toLowerCase() === 'alt+x') {
          const lang = I18n ? I18n.resolveLanguage(settings.language) : 'ru';
          if (els.hotkeySkipHint) {
            els.hotkeySkipHint.classList.add('is-error');
            els.hotkeySkipHint.textContent = lang === 'ru'
              ? 'Конфликт: Alt+X уже назначен на скриншот!'
              : 'Conflict: Alt+X is already assigned to screenshot!';
          }
          return;
        }
        clearHotkeyConflict(els.hotkeySkipHint, 'hotkeySkipHint',
          'Кликните и нажмите нужные клавиши (по умолчанию Alt+X)',
          'Click and press keys (default: Alt+X)');
        persist({ hotkeySkip: 'Alt+X' });
      });
    }

    // Tab 3 Whitelist & Benchmark
    els.wlModeRail.querySelectorAll('.seg-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        persist({ whitelistEnabled: btn.dataset.wl === 'only' });
      });
    });
    els.wlAddDomain.addEventListener('click', () => addWhitelist('domain'));
    els.wlAddPage.addEventListener('click', () => addWhitelist('page'));
    els.wlAddPath.addEventListener('click', () => addWhitelist('path'));

    els.openSettingsBtn.addEventListener('click', () => {
      if (hasChrome && chrome.runtime && chrome.runtime.openOptionsPage) {
        chrome.runtime.openOptionsPage();
      } else {
        window.open('../pages/onboarding.html', '_blank');
      }
    });
  }

  function renderTelemetryResponse(resp) {
    const lang = I18n ? I18n.resolveLanguage(settings.language) : 'ru';
    if (!resp || (!resp.telemetry && !resp.drmProtected)) {
      els.telemetryDot.classList.remove('live', 'warn');
      els.telemetryText.textContent = I18n ? I18n.t('telemetryNoVideo', lang) : 'Видео на вкладке не обнаружено';
      return;
    }
    if (resp.drmProtected || (resp.telemetry && resp.telemetry.drmProtected)) {
      els.telemetryDot.classList.remove('live');
      els.telemetryDot.classList.add('warn');
      els.telemetryText.textContent = I18n ? I18n.t('telemetryDrm', lang) : 'Защищено DRM (Widevine)';
      return;
    }
    const t = resp.telemetry;
    if (t.corsBlocked) {
      els.telemetryDot.classList.remove('live');
      els.telemetryDot.classList.add('warn');
      els.telemetryText.textContent = I18n ? I18n.t('telemetryCors', lang) : 'Ограничено DRM/CORS';
      return;
    }
    els.telemetryDot.classList.remove('warn');
    els.telemetryDot.classList.add('live');
    const fpsStr = t.paused ? (I18n ? I18n.t('hudPause', lang) : 'Пауза') : `${t.outputFps} FPS`;
    const modeObj = Config.ENHANCEMENT_MODES[t.mode];
    const tag = modeObj && modeObj.tag ? ` · ${modeObj.tag}` : '';
    const playerTag = (t.adapterName || resp.adapterName) ? `${t.adapterName || resp.adapterName} · ` : '';
    els.telemetryText.textContent = `${playerTag}${t.srcWidth}x${t.srcHeight} -> ${t.outWidth}x${t.outHeight} · ${fpsStr}${tag}`;
  }

  function pollTelemetry() {
    if (!hasChrome || !activeTab || !activeTab.id) return;
    chrome.runtime.sendMessage({ type: 'GET_TAB_TELEMETRY', tabId: activeTab.id }, (resp) => {
      if (!chrome.runtime.lastError && resp) {
        renderTelemetryResponse(resp);
        return;
      }
      chrome.tabs.sendMessage(activeTab.id, { type: 'GET_TELEMETRY' }, (directResp) => {
        if (chrome.runtime.lastError) {
          renderTelemetryResponse(null);
          return;
        }
        renderTelemetryResponse(directResp);
      });
    });
  }

  function init() {
    bindEvents();
    if (hasChrome) {
      chrome.storage.local.get(['anipureSettings', 'lumascaleSettings'], (res) => {
        const s = res ? (res.anipureSettings || res.lumascaleSettings) : null;
        committedSettings = Config.mergeSettings(s);
        recomputeOptimisticSettings();
        renderUI();
      });
      chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
        activeTab = tabs && tabs[0] ? tabs[0] : null;
        renderUI();
        pollTelemetry();
        setInterval(pollTelemetry, 1200);
      });
    } else {
      try {
        const raw = localStorage.getItem('anipureSettings') || localStorage.getItem('lumascaleSettings');
        const saved = JSON.parse(raw || 'null');
        committedSettings = Config.mergeSettings(saved);
        recomputeOptimisticSettings();
      } catch (_) {}
      renderUI();
    }
  }

  init();
})();
