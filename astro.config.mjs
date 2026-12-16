// @ts-check
import { defineConfig } from 'astro/config';
import cloudflare from '@astrojs/cloudflare';
import react from '@astrojs/react';
import tailwindcss from '@tailwindcss/vite';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { execSync } from 'node:child_process';

// Cache-bust token for the maker engine. The engine .js live at fixed /assets
// URLs cached `immutable` for a year (see public/_headers), so a browser only
// refetches one when its URL changes. make.astro appends `?v=<this>` to every
// engine <script>. Deriving the token from the engine's own bytes means any
// engine edit changes it automatically — no one has to remember to bump a
// version string. (Forgetting to bump a hardcoded one shipped several engine
// fixes that never reached cached browsers, because the URL never changed.)
function engineVersion() {
  const dir = fileURLToPath(new URL('./public/assets', import.meta.url));
  const h = createHash('sha256');
  /** @param {string} d */
  const walk = (d) => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (name.endsWith('.js')) h.update(name).update(readFileSync(p));
    }
  };
  walk(dir);
  return h.digest('hex').slice(0, 12);
}

// The commit the client bundle is built from, sent with every maker event as
// clientBuild (ADR 0088) so the admin page can tell stale cached clients from
// current ones. Falls back to 'dev' outside a git checkout.
function clientBuild() {
  try {
    return execSync('git rev-parse --short=12 HEAD', { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim() || 'dev';
  } catch {
    return 'dev';
  }
}

// Serve and copy onnxruntime-web's WASM runtime under /reader/ without
// committing the .wasm files. Only the plain WASM build is needed (no WebGPU).
const ORT_WASM_FILES = ['ort-wasm-simd-threaded.wasm', 'ort-wasm-simd-threaded.mjs'];

/** @returns {import('astro').AstroIntegration} */
function ortWasmAssets() {
  const ortDist = fileURLToPath(new URL('./node_modules/onnxruntime-web/dist', import.meta.url));
  return {
    name: 'ort-wasm-assets',
    hooks: {
      'astro:config:setup': ({ updateConfig }) => {
        updateConfig({
          vite: {
            plugins: [
              {
                name: 'serve-ort-wasm-dev',
                configureServer(server) {
                  server.middlewares.use((req, res, next) => {
                    const urlPath = (req.url || '').split('?')[0];
                    for (const file of ORT_WASM_FILES) {
                      if (urlPath === `/reader/${file}`) {
                        const src = join(ortDist, file);
                        if (existsSync(src)) {
                          res.setHeader(
                            'Content-Type',
                            file.endsWith('.wasm') ? 'application/wasm' : 'text/javascript; charset=utf-8',
                          );
                          res.end(readFileSync(src));
                          return;
                        }
                      }
                    }
                    next();
                  });
                },
              },
            ],
          },
        });
      },
      'astro:build:done': ({ dir }) => {
        const outDir = join(fileURLToPath(dir), 'reader');
        mkdirSync(outDir, { recursive: true });
        for (const file of ORT_WASM_FILES) {
          copyFileSync(join(ortDist, file), join(outDir, file));
        }
      },
    },
  };
}

// fonthead.dev — Astro 5 SSR on the Cloudflare Workers adapter.
// Bindings (DB, FONTS, ASSETS) come from wrangler.jsonc and are reached at
// request time via Astro.locals.runtime.env. platformProxy surfaces them in dev.
export default defineConfig({
  output: 'server',
  // Four 10 MB source sheets, three 5 MB font files, a 2 MB share card,
  // and multipart overhead. Each file is also checked by the publish action.
  security: { actionBodySizeLimit: 60 * 1024 * 1024 },
  adapter: cloudflare({
    platformProxy: { enabled: true },
    imageService: 'compile',
  }),
  integrations: [react(), ortWasmAssets()],
  vite: {
    plugins: [tailwindcss()],
    optimizeDeps: { exclude: ['onnxruntime-web', 'onnxruntime-web/wasm'] },
    // Baked in at build: make.astro reads __ENGINE_V__ for the engine ?v=;
    // analytics-session.ts reads __CLIENT_BUILD__.
    define: { __ENGINE_V__: JSON.stringify(engineVersion()), __CLIENT_BUILD__: JSON.stringify(clientBuild()) },
  },
});
