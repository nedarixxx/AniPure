'use strict';

const fs = require('node:fs');
const path = require('node:path');
const https = require('node:https');

const BASE = 'https://raw.githubusercontent.com/bloc97/Anime4K/master/glsl/';
const MODELS = {
  Restore_CNN_S: 'Restore/Anime4K_Restore_CNN_S.glsl',
  Restore_CNN_M: 'Restore/Anime4K_Restore_CNN_M.glsl',
  Restore_CNN_L: 'Restore/Anime4K_Restore_CNN_L.glsl',
  Restore_CNN_VL: 'Restore/Anime4K_Restore_CNN_VL.glsl',
  Restore_CNN_Soft_S: 'Restore/Anime4K_Restore_CNN_Soft_S.glsl',
  Restore_CNN_Soft_M: 'Restore/Anime4K_Restore_CNN_Soft_M.glsl',
  Restore_CNN_Soft_L: 'Restore/Anime4K_Restore_CNN_Soft_L.glsl',
  Restore_CNN_Soft_VL: 'Restore/Anime4K_Restore_CNN_Soft_VL.glsl',
  Upscale_CNN_x2_S: 'Upscale/Anime4K_Upscale_CNN_x2_S.glsl',
  Upscale_CNN_x2_M: 'Upscale/Anime4K_Upscale_CNN_x2_M.glsl',
  Upscale_CNN_x2_L: 'Upscale/Anime4K_Upscale_CNN_x2_L.glsl',
  Upscale_CNN_x2_VL: 'Upscale/Anime4K_Upscale_CNN_x2_VL.glsl',
  Upscale_GAN_x2_M: 'Upscale/Anime4K_Upscale_GAN_x2_M.glsl',
  Upscale_Denoise_CNN_x2_M: 'Upscale%2BDenoise/Anime4K_Upscale_Denoise_CNN_x2_M.glsl'
};

function fetchText(url) {
  return new Promise((resolve, reject) => {
    https.get(url, (res) => {
      if (res.statusCode !== 200) {
        return reject(new Error(`${url} -> HTTP ${res.statusCode}`));
      }
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => resolve(data));
    }).on('error', reject);
  });
}

async function main() {
  const modelsDir = path.resolve(__dirname, '..', 'src', 'shaders', 'models');
  fs.mkdirSync(modelsDir, { recursive: true });
  let totalBytes = 0;

  for (const [key, rel] of Object.entries(MODELS)) {
    const raw = await fetchText(BASE + rel);
    const cleaned = raw
      .split(/\r?\n/)
      .filter((line) => !line.startsWith('// ') && line.trim() !== '//')
      .join('\n')
      .trim();
    const outPath = path.join(modelsDir, `${key}.glsl`);
    fs.writeFileSync(outPath, cleaned, 'utf8');
    totalBytes += cleaned.length;
    console.log(`Fetched ${key}.glsl: ${cleaned.length} bytes`);
  }

  console.log(`Successfully wrote ${Object.keys(MODELS).length} model files to ${modelsDir} (${Math.round(totalBytes / 1024)} KB total)`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
