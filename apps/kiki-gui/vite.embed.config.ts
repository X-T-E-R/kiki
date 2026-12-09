import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

import { pdfAssetsPlugin } from './vite/pdfAssets';

const packageJson = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as {
  version: string;
};
const serverTarget = process.env['KIKI_SERVER_URL'] || 'http://127.0.0.1:58627';

export default defineConfig({
  base: './',
  plugins: [
    react(),
    tailwindcss(),
    pdfAssetsPlugin(),
  ],
  define: {
    __KIKI_PROXY_TARGET__: JSON.stringify(serverTarget),
    'import.meta.env.VITE_APP_VERSION': JSON.stringify(
      process.env['VITE_APP_VERSION']?.trim() || packageJson.version,
    ),
    'import.meta.env.VITE_BUILD_SHA': JSON.stringify(
      process.env['VITE_BUILD_SHA']?.trim() || process.env['KIKI_BUILD_SHA']?.trim() || '',
    ),
    'import.meta.env.VITE_UPDATE_CHANNEL': JSON.stringify(process.env['KIKI_UPDATE_CHANNEL'] ?? 'stable'),
  },
  build: {
    outDir: 'dist-embed',
    emptyOutDir: true,
    target: 'es2022',
    rollupOptions: {
      input: fileURLToPath(new URL('./embed.html', import.meta.url)),
    },
  },
});
