import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { resolve } from 'path';
import { copyFileSync, mkdirSync, existsSync } from 'fs';
import { build } from 'vite';
import type { Plugin } from 'vite';

// Plugin to copy manifest.json to dist
function copyManifest() {
  return {
    name: 'copy-manifest',
    writeBundle() {
      const distDir = resolve(__dirname, 'dist');
      if (!existsSync(distDir)) {
        mkdirSync(distDir, { recursive: true });
      }
      copyFileSync(
        resolve(__dirname, 'manifest.json'),
        resolve(distDir, 'manifest.json')
      );
    },
  };
}

// Plugin to build content script as IIFE (no ES modules)
// Content scripts can't use ES modules in Chrome extensions
function buildContentScript() {
  return {
    name: 'build-content-script',
    async closeBundle() {
      await build({
        configFile: false,
        build: {
          outDir: 'dist/src',
          emptyOutDir: false,
          lib: {
            entry: resolve(__dirname, 'src/content/content-script.ts'),
            name: 'SlimeContentScript',
            formats: ['iife'],
            fileName: () => 'content-script.js',
          },
          rollupOptions: {
            output: {
              extend: true,
            },
          },
        },
        resolve: {
          alias: {
            '@': resolve(__dirname, 'src'),
          },
        },
      });
    },
  };
}

// The MCP helper runs in Node outside the browser. Ship it with the extension so
// the settings page can offer it, with the installer, as one setup file.
function mcpHostBundle(): Plugin {
  return {
    name: 'slime-mcp-host-bundle',
    apply: 'build',
    async generateBundle() {
      for (const [entry, fileName] of [['main.ts', 'mcp/host.mjs'], ['install.ts', 'mcp/install.mjs']]) {
        const result = await build({
          configFile: false, publicDir: false, logLevel: 'error',
          build: {
            write: false, target: 'node20', ssr: resolve(__dirname, 'mcp-host', entry),
            rollupOptions: { output: { format: 'es' } },
          },
        });
        const outputs = Array.isArray(result) ? result : [result];
        const chunk = outputs.flatMap(output => 'output' in output ? output.output : []).find(file => file.type === 'chunk');
        if (!chunk || chunk.type !== 'chunk') throw new Error(`MCP helper bundle ${entry} was not generated.`);
        this.emitFile({ type: 'asset', fileName, source: chunk.code });
      }
    },
  };
}

export default defineConfig({
  plugins: [
    react({
      babel: {
        plugins: [['babel-plugin-react-compiler']],
      },
    }),
    tailwindcss(),
    copyManifest(),
    buildContentScript(),
    mcpHostBundle(),
  ],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    rollupOptions: {
      input: {
        popup: resolve(__dirname, 'popup.html'),
        options: resolve(__dirname, 'options.html'),
        'service-worker': resolve(__dirname, 'src/background/service-worker.ts'),
        'page-bridge': resolve(__dirname, 'src/content/page-bridge.ts'),
      },
      output: {
        entryFileNames: (chunkInfo) => {
          if (chunkInfo.name === 'service-worker' || chunkInfo.name === 'page-bridge') {
            return 'src/[name].js';
          }
          return 'assets/[name]-[hash].js';
        },
        chunkFileNames: 'assets/[name]-[hash].js',
        assetFileNames: 'assets/[name]-[hash].[ext]',
      },
    },
  },
  resolve: {
    alias: {
      '@': resolve(__dirname, 'src'),
    },
  },
});
