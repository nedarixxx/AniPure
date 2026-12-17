(function (root) {
  'use strict';

  const MODEL_KEYS = [
    'Restore_CNN_S',
    'Restore_CNN_M',
    'Restore_CNN_L',
    'Restore_CNN_VL',
    'Restore_CNN_Soft_S',
    'Restore_CNN_Soft_M',
    'Restore_CNN_Soft_L',
    'Restore_CNN_Soft_VL',
    'Upscale_CNN_x2_S',
    'Upscale_CNN_x2_M',
    'Upscale_CNN_x2_L',
    'Upscale_CNN_x2_VL',
    'Upscale_GAN_x2_M',
    'Upscale_Denoise_CNN_x2_M'
  ];

  // Node.js / unit test environment: load .glsl files synchronously from src/shaders/models/
  if (typeof module !== 'undefined' && module.exports) {
    const fs = require('node:fs');
    const path = require('node:path');
    const modelsDir = path.join(__dirname, 'models');
    const models = {};
    for (const key of MODEL_KEYS) {
      const filePath = path.join(modelsDir, key + '.glsl');
      if (fs.existsSync(filePath)) {
        models[key] = fs.readFileSync(filePath, 'utf8');
      }
    }
    module.exports = models;
    return;
  }

  // Browser / Extension environment: lazy on-demand GLSL loader (saves ~985 KB RAM per frame)
  const scriptBase = (typeof document !== 'undefined' && document.currentScript && document.currentScript.src)
    ? document.currentScript.src
    : null;

  const cache = {};
  const inflight = new Map();

  function resolveModelUrl(key) {
    if (typeof chrome !== 'undefined' && chrome.runtime && typeof chrome.runtime.getURL === 'function') {
      try {
        if (chrome.runtime.id) {
          return chrome.runtime.getURL(`src/shaders/models/${key}.glsl`);
        }
      } catch (_) {}
    }
    if (scriptBase) {
      return new URL(`./models/${key}.glsl`, scriptBase).href;
    }
    return `../src/shaders/models/${key}.glsl`;
  }

  function loadModel(key) {
    if (!MODEL_KEYS.includes(key)) {
      return Promise.reject(new Error('Unknown Anime4K model: ' + key));
    }
    if (cache[key]) {
      return Promise.resolve(cache[key]);
    }
    if (inflight.has(key)) {
      return inflight.get(key);
    }
    const url = resolveModelUrl(key);
    const promise = fetch(url)
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status} loading ${key}.glsl`);
        return res.text();
      })
      .then((glsl) => {
        cache[key] = glsl;
        inflight.delete(key);
        return glsl;
      })
      .catch((err) => {
        inflight.delete(key);
        throw err;
      });
    inflight.set(key, promise);
    return promise;
  }

  function preloadModels(keys) {
    if (!Array.isArray(keys) || keys.length === 0) return Promise.resolve([]);
    const unique = Array.from(new Set(keys)).filter(k => MODEL_KEYS.includes(k));
    return Promise.all(unique.map(k => loadModel(k)));
  }

  function hasAllModels(keys) {
    if (!Array.isArray(keys) || keys.length === 0) return true;
    return keys.every(k => Boolean(cache[k]));
  }

  root.LumaScaleAnime4KModels = cache;
  root.AniPureAnime4KModels = cache;
  root.AniPureModelLoader = {
    MODEL_KEYS,
    cache,
    loadModel,
    preloadModels,
    hasAllModels,
    resolveModelUrl
  };
})(typeof globalThis !== 'undefined' ? globalThis : window);
