'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const Config = require('../src/shared/config.js');
const Players = require('../src/shared/players.js');
const Shaders = require('../src/shared/shaders.js');
const Models = require('../src/shaders/anime4k-models.js');
const CnnRunner = require('../src/engine/cnn-runner.js');

test('AniPure v0.5.0 Core & Anime4K CNN Unit Tests', async (t) => {
  await t.test('TC-01: Manifest V3 structure, rules.json (CORS) and all files exist', () => {
    const rootDir = path.resolve(__dirname, '..');
    const manifest = JSON.parse(fs.readFileSync(path.join(rootDir, 'manifest.json'), 'utf8'));
    assert.equal(manifest.manifest_version, 3);
    assert.equal(manifest.content_scripts[0].all_frames, true);
    assert.ok(manifest.permissions.includes('declarativeNetRequest'));
    assert.ok(fs.existsSync(path.join(rootDir, 'rules.json')));
    assert.ok(fs.existsSync(path.join(rootDir, 'THIRD_PARTY_NOTICES.md')));
    assert.ok(fs.existsSync(path.join(rootDir, manifest.background.service_worker)));
    assert.ok(fs.existsSync(path.join(rootDir, manifest.action.default_popup)));
    assert.ok(fs.existsSync(path.join(rootDir, manifest.options_page)));
  });

  await t.test('TC-02: All 14 official Anime4K v4 CNN/VL/GAN models parse cleanly into GLSL ES 3.00 passes', () => {
    const keys = Object.keys(Models);
    assert.equal(keys.length, 14);
    for (const k of keys) {
      const passes = CnnRunner.parseMpvPasses(Models[k]);
      assert.ok(passes.length >= 4, `${k} should have >= 4 passes`);
      for (const p of passes) {
        const frag = CnnRunner.translatePassToFragShader(p);
        assert.ok(frag.includes('#version 300 es'));
        assert.ok(frag.includes('lsOutColor = hook();'));
      }
    }
    assert.ok(Shaders.LUMA_FUSED_FRAG_SHADER.includes('uIsCnnOutput'));
  });

  await t.test('TC-03: Target resolution calculation keeps aspect ratio and respects caps', () => {
    const d1080 = Config.computeTargetDimensions(1280, 720, '1080p', 1280, 720, 4096);
    assert.deepEqual(d1080, { width: 1920, height: 1080 });

    const d1440 = Config.computeTargetDimensions(1280, 720, '1440p', 1280, 720, 4096);
    assert.deepEqual(d1440, { width: 2560, height: 1440 });

    const dCap = Config.computeTargetDimensions(1280, 720, '2160p', 1280, 720, 2048);
    assert.ok(dCap.width <= 2048 && dCap.height <= 2048);
  });

  await t.test('TC-04: Benchmark classifier assigns Ultra + GAN Max for RTX 4060 and Eco for weak iGPU', () => {
    const rtx4060 = Config.classifyBenchmarkResult({
      fastMs: 0.2, balancedMs: 1.5, qualityMs: 6.5, ultraMs: 18.2, flowMs: 4.1
    });
    assert.equal(rtx4060.recommendedTier, 'ultra');
    assert.equal(rtx4060.recommendedMode, 'mode_gan');
    assert.equal(rtx4060.recommendedInterpolation, '60');

    const weakLaptop = Config.classifyBenchmarkResult({
      fastMs: 3.5, balancedMs: 38.0, qualityMs: 75.0, ultraMs: 160.0, flowMs: 45.0
    });
    assert.equal(weakLaptop.recommendedTier, 'fast');
    assert.equal(weakLaptop.recommendedMode, 'eco_fast');
    assert.equal(weakLaptop.recommendedInterpolation, 'off');

    const midLaptop = Config.classifyBenchmarkResult({
      fastMs: 1.8, balancedMs: 16.5, qualityMs: 45.0, ultraMs: 95.0, flowMs: 24.0
    });
    assert.equal(midLaptop.recommendedTier, 'balanced');
    assert.equal(midLaptop.recommendedMode, 'mode_lite');
  });

  await t.test('TC-05: Whitelist extraction and matching for page, domain, and parent path', () => {
    const pageEntry = Config.extractWhitelistEntry('https://animego.org/anime/frieren-123', 'page');
    const domEntry = Config.extractWhitelistEntry('https://animego.org/anime/frieren-123', 'domain');
    const pathEntry = Config.extractWhitelistEntry('https://animego.org/anime/frieren-123', 'path');

    assert.equal(Config.matchesWhitelist('https://sub.animego.org/watch/1', true, [domEntry]), true);
    assert.equal(Config.matchesWhitelist('https://other.org/watch/1', true, [domEntry]), false);
    assert.equal(Config.matchesWhitelist('https://animego.org/anime/other-456', true, [pathEntry]), true);
    assert.equal(Config.matchesWhitelist('https://animego.org/anime/frieren-123', true, [pageEntry]), true);
    assert.equal(Config.matchesWhitelist('https://anything.com/', false, []), true);
  });

  await t.test('TC-06: Auto-throttle steps down gracefully when render time exceeds budget', () => {
    const down1 = Config.evaluateAutoThrottle(22, 'ultra', 60);
    assert.equal(down1.shouldDowngrade, true);
    assert.equal(down1.nextTier, 'quality');
    assert.equal(down1.disableInterpolation, true);

    const ok = Config.evaluateAutoThrottle(12, 'balanced', 0);
    assert.equal(ok.shouldDowngrade, false);
  });

  await t.test('TC-07: Effective params select right CNN/GAN chain per tier & mode', () => {
    const ultraGan = Config.resolveEffectiveParams({ tier: 'ultra', mode: 'mode_gan' });
    assert.equal(ultraGan.useCnn, true);
    assert.deepEqual(ultraGan.cnnModels, ['Restore_CNN_Soft_VL', 'Upscale_GAN_x2_M', 'Restore_CNN_Soft_S']);

    const ultraBB = Config.resolveEffectiveParams({ tier: 'ultra', mode: 'mode_bb' });
    assert.deepEqual(ultraBB.cnnModels, ['Restore_CNN_Soft_VL', 'Upscale_CNN_x2_VL', 'Restore_CNN_Soft_S']);

    const laptopBB = Config.resolveEffectiveParams({ tier: 'balanced', mode: 'mode_bb' });
    assert.equal(laptopBB.useCnn, true);
    assert.deepEqual(laptopBB.cnnModels, ['Restore_CNN_Soft_S', 'Upscale_CNN_x2_S']);

    const eco = Config.resolveEffectiveParams({ tier: 'fast', mode: 'eco_fast' });
    assert.equal(eco.useCnn, false);
    assert.deepEqual(eco.cnnModels, []);
  });

  await t.test('TC-08: Color profiles and anti-flash resolve accurately', () => {
    assert.equal(Object.keys(Config.COLOR_PROFILES).length, 6);
    const cinema = Config.resolveEffectiveParams({
      tier: 'ultra',
      mode: 'mode_gan',
      colorProfile: 'cinema',
      antiFlash: true
    });
    assert.equal(cinema.colorProfileId, 'cinema');
    assert.equal(cinema.colorProfileIndex, 4);
    assert.equal(cinema.antiFlash, true);
    assert.ok(Shaders.LUMA_FUSED_FRAG_SHADER.includes('applyColorProfile'));
    assert.ok(Shaders.LUMA_FUSED_FRAG_SHADER.includes('applyAntiFlash'));
    assert.ok(Shaders.LUMA_FUSED_FRAG_SHADER.includes('applyVignette'));
    const vig = Config.resolveEffectiveParams({ vignette: 0.35 });
    assert.equal(vig.vignette, 0.35);
  });

  await t.test('TC-09: Internationalization (i18n) auto-detection, priority resolution & dictionary translation', () => {
    const I18n = require('../src/shared/i18n.js');
    assert.ok(I18n);

    // Direct manual override
    assert.equal(I18n.resolveLanguage('ru'), 'ru');
    assert.equal(I18n.resolveLanguage('en'), 'en');

    // Auto-detection rules:
    // Russian, Belarusian, Ukrainian resolve to 'ru'.
    // All other browser locales (e.g. German, French, Spanish, Japanese, English) default to 'en' priority language.
    assert.equal(I18n.resolveLanguage('auto', 'de-DE'), 'en');
    assert.equal(I18n.resolveLanguage('auto', 'fr-FR'), 'en');
    assert.equal(I18n.resolveLanguage('auto', 'ja-JP'), 'en');
    assert.equal(I18n.resolveLanguage('auto', 'es-ES'), 'en');
    assert.equal(I18n.resolveLanguage('auto', 'en-US'), 'en');

    assert.equal(I18n.resolveLanguage('auto', 'ru-RU'), 'ru');
    assert.equal(I18n.resolveLanguage('auto', 'uk-UA'), 'ru');
    assert.equal(I18n.resolveLanguage('auto', 'be-BY'), 'ru');

    // Translations and parameter interpolation
    assert.equal(I18n.t('playerOn', 'en'), 'AniPure: ON');
    assert.equal(I18n.t('playerOn', 'ru'), 'AniPure: ВКЛ');
    assert.equal(I18n.t('toastThrottle', 'en', { tier: 'Balanced' }), 'Auto-optimization: switched to "Balanced" for smooth playback');
    assert.equal(I18n.t('toastThrottle', 'ru', { tier: 'Баланс' }), 'Авто-оптимизация: переключено на «Баланс» для плавности');

    // Benchmark classification with English and Russian locales
    const rtxRu = Config.classifyBenchmarkResult({ ultraMs: 15 }, 'ru');
    assert.ok(rtxRu.gpuClass.includes('Мощная'));

    const rtxEn = Config.classifyBenchmarkResult({ ultraMs: 15 }, 'en');
    assert.ok(rtxEn.gpuClass.includes('High-Performance'));
  });

  await t.test('TC-10: Clean frame screenshot hotkey & independent vignette settings validation', () => {
    assert.equal(Config.DEFAULT_SETTINGS.hotkeyScreenshot, 'Alt+S');
    assert.equal(Config.DEFAULT_SETTINGS.vignette, 0.0);

    const merged = Config.mergeSettings({
      hotkeyScreenshot: 'Alt+Shift+S',
      vignette: 0.4
    });
    assert.equal(merged.hotkeyScreenshot, 'Alt+Shift+S');
    assert.equal(merged.vignette, 0.4);

    // Empty or invalid hotkey falls back safely to Alt+S
    const fallback = Config.mergeSettings({ hotkeyScreenshot: '   ' });
    assert.equal(fallback.hotkeyScreenshot, 'Alt+S');

    // Vignette remains independent across mode switches
    const paramsGan = Config.resolveEffectiveParams({ mode: 'mode_gan', vignette: 0.25 });
    assert.equal(paramsGan.vignette, 0.25);

    const paramsEco = Config.resolveEffectiveParams({ mode: 'eco_fast', vignette: 0.25 });
    assert.equal(paramsEco.vignette, 0.25);
  });

  await t.test('TC-11: Skip opening / ending (85 sec) settings, duration clamping, i18n & hotkey validation', () => {
    assert.equal(Config.DEFAULT_SETTINGS.skipOpEnabled, true);
    assert.equal(Config.DEFAULT_SETTINGS.skipDuration, 85);
    assert.equal(Config.DEFAULT_SETTINGS.hotkeySkip, 'Alt+X');

    const merged = Config.mergeSettings({
      skipOpEnabled: false,
      skipDuration: 90,
      hotkeySkip: 'Alt+N'
    });
    assert.equal(merged.skipOpEnabled, false);
    assert.equal(merged.skipDuration, 90);
    assert.equal(merged.hotkeySkip, 'Alt+N');

    // Clamping duration
    const clampedLow = Config.mergeSettings({ skipDuration: 2 });
    assert.equal(clampedLow.skipDuration, 10);
    const clampedHigh = Config.mergeSettings({ skipDuration: 999 });
    assert.equal(clampedHigh.skipDuration, 180);

    // Fallback for invalid hotkey
    const fallback = Config.mergeSettings({ hotkeySkip: '  ' });
    assert.equal(fallback.hotkeySkip, 'Alt+X');

    // i18n verification
    const I18n = require('../src/shared/i18n.js');
    assert.equal(I18n.t('skipBtn', 'ru', { sec: 85 }), 'Пропуск (85 сек)');
    assert.equal(I18n.t('skipBtn', 'en', { sec: 85 }), 'Skip (85s)');
    assert.equal(I18n.t('skipOsd', 'ru', { sec: 85 }), '+85 сек');
    assert.equal(I18n.t('skipOsd', 'en', { sec: 85 }), '+85s');
    assert.ok(I18n.t('skipToggleTitle', 'ru').length > 0);
    assert.ok(I18n.t('skipToggleTitle', 'en').length > 0);
  });

  await t.test('TC-12: Priority 1 & 2 player adapters, YouTube Shorts, Twitch Live vs VOD, and iframe whitelist', () => {
    const expectedIds = ['kodik', 'crunchyroll', 'aniboom', 'sibnet', 'playerjs', 'jwplayer', 'youtube', 'vk', 'twitch', 'rutube', 'dzen'];
    const actualIds = Players.PLAYER_ADAPTERS.map(a => a.id);
    for (const id of expectedIds) {
      assert.ok(actualIds.includes(id), `Missing player adapter: ${id}`);
    }

    assert.equal(Players.detectPlayerAdapter('https://kodik.cc/seria/12345/abc/720p', null).id, 'kodik');
    assert.equal(Players.detectPlayerAdapter('https://aniboom.one/embed/xyz', null).id, 'aniboom');
    assert.equal(Players.detectPlayerAdapter('https://video.sibnet.ru/shell.php?videoid=123', null).id, 'sibnet');
    assert.equal(Players.detectPlayerAdapter('https://www.crunchyroll.com/watch/G123', null).id, 'crunchyroll');
    assert.equal(Players.detectPlayerAdapter('https://www.youtube.com/watch?v=jNQXAC9IVRw', null).id, 'youtube');
    assert.equal(Players.detectPlayerAdapter('https://vkvideo.ru/video-1_2', null).id, 'vk');
    assert.equal(Players.detectPlayerAdapter('https://www.twitch.tv/shroud', null).id, 'twitch');
    assert.equal(Players.detectPlayerAdapter('https://rutube.ru/video/abc/', null).id, 'rutube');
    assert.equal(Players.detectPlayerAdapter('https://dzen.ru/video/watch/123', null).id, 'dzen');

    const yt = Players.detectPlayerAdapter('https://www.youtube.com/shorts/abc', null);
    assert.equal(Players.isAdapterShorts(yt, 'https://www.youtube.com/shorts/abc', null), true);
    assert.equal(Players.isAdapterShorts(yt, 'https://www.youtube.com/watch?v=abc', null), false);

    const tw = Players.detectPlayerAdapter('https://www.twitch.tv/shroud', null);
    assert.equal(Players.isAdapterLive(tw, 'https://www.twitch.tv/shroud', null, null), true);
    assert.equal(Players.isAdapterLive(tw, 'https://www.twitch.tv/videos/123456', null, null), false);
    assert.equal(Players.isAdapterLive(tw, 'https://clips.twitch.tv/embed?clip=TestClip&parent=example.com', null, null), false);

    // Query-preserving page whitelist & legacy compatibility
    const ytPage = Config.extractWhitelistEntry('https://www.youtube.com/watch?v=abc123', 'page');
    assert.equal(ytPage.value, 'https://www.youtube.com/watch?v=abc123');
    assert.equal(Config.matchesWhitelist('https://www.youtube.com/watch?v=abc123', true, [ytPage]), true);
    assert.equal(Config.matchesWhitelist('https://www.youtube.com/watch?v=other999', true, [ytPage]), false);

    // Iframe whitelist fallback: player is on kodik.cc, parent tab is animego.org
    const animegoDom = Config.extractWhitelistEntry('https://animego.org/anime/frieren-123', 'domain');
    assert.equal(Config.matchesWhitelist('https://kodik.cc/seria/123', true, [animegoDom]), false);
    assert.equal(Config.matchesWhitelist('https://kodik.cc/seria/123', true, [animegoDom], ['https://animego.org/anime/frieren-123']), true);
  });

  await t.test('TC-13: Version 0.5.0 sync, lazy GLSL bundle (<250 KB content_scripts), TrustedHTML safety, DNR & i18n parity', () => {
    const rootDir = path.resolve(__dirname, '..');
    const manifest = JSON.parse(fs.readFileSync(path.join(rootDir, 'manifest.json'), 'utf8'));
    assert.equal(manifest.version, '0.5.0');
    assert.equal(Config.APP_META.version, '0.5.0');

    // Lazy GLSL models are served via web_accessible_resources, keeping content_scripts lightweight
    assert.ok(Array.isArray(manifest.web_accessible_resources));
    assert.ok(manifest.web_accessible_resources.some(r => r.resources.includes('src/shaders/models/*.glsl')));
    const csFiles = [...manifest.content_scripts[0].js, ...manifest.content_scripts[0].css];
    const totalBytes = csFiles.reduce((sum, f) => sum + fs.statSync(path.join(rootDir, f)).size, 0);
    assert.ok(totalBytes < 250 * 1024, `content_scripts payload should be < 250 KB, got ${totalBytes} bytes`);

    const contentSrc = fs.readFileSync(path.join(rootDir, 'src/content/content.js'), 'utf8');
    assert.equal(/\.(innerHTML|outerHTML|insertAdjacentHTML)\b/.test(contentSrc), false, 'content.js must not use innerHTML (Trusted Types CSP on YouTube)');

    const rules = JSON.parse(fs.readFileSync(path.join(rootDir, 'rules.json'), 'utf8'));
    assert.ok(Array.isArray(rules[0].condition.excludedRequestDomains));
    assert.ok(rules[0].condition.excludedRequestDomains.includes('youtube.com'));
    assert.ok(rules[0].condition.excludedRequestDomains.includes('netflix.com'));

    const I18n = require('../src/shared/i18n.js');
    const ruKeys = Object.keys(I18n.TRANSLATIONS.ru).sort();
    const enKeys = Object.keys(I18n.TRANSLATIONS.en).sort();
    assert.deepEqual(ruKeys, enKeys);
  });

  await t.test('TC-14: CNN path uLineEnhance/uOrigTexelSize, dead shader cleanup, FPS autoThrottle & autoEnable', () => {
    // CNN output branch must actually use uLineEnhance and uOrigTexelSize
    const fused = Shaders.LUMA_FUSED_FRAG_SHADER;
    const cnnStart = fused.indexOf('if (uIsCnnOutput > 0.5)');
    const cnnEnd = fused.indexOf('vec3 cRaw = texture', cnnStart);
    const cnnBranch = fused.slice(cnnStart, cnnEnd);
    assert.ok(cnnBranch.includes('uLineEnhance'), 'CNN branch must apply uLineEnhance');
    assert.ok(cnnBranch.includes('uOrigTexelSize'), 'CNN branch must use uOrigTexelSize');

    // Legacy unused shaders removed
    assert.equal(Shaders.ANIME4K_PREPARE_FRAG_SHADER, undefined);
    assert.equal(Shaders.ANIME4K_PUSH_COLOR_FRAG_SHADER, undefined);

    // FPS-based autoThrottle catches GPU overload even when async CPU renderMs is tiny (0.2ms)
    const fpsDrop = Config.evaluateAutoThrottle(0.2, 'ultra', 0, 12, 24);
    assert.equal(fpsDrop.shouldDowngrade, true);
    assert.equal(fpsDrop.nextTier, 'quality');

    const fpsHealthy = Config.evaluateAutoThrottle(0.2, 'ultra', 0, 23, 24);
    assert.equal(fpsHealthy.shouldDowngrade, false);

    // autoEnable setting defaults false and merges cleanly
    assert.equal(Config.DEFAULT_SETTINGS.autoEnable, false);
    assert.equal(Config.mergeSettings({ autoEnable: true }).autoEnable, true);
  });
});
