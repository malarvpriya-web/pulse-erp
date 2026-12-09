import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import path from "path";
import { fileURLToPath } from 'url';
import { execSync } from 'child_process';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Dev-only utilities that must never be shipped in a production bundle.
// Vite tree-shakes them automatically in production because no component
// imports them — but this explicit external guard is a belt-and-suspenders
// safeguard in case someone accidentally adds an import.
function devOnlyExternals() {
  return {
    name: 'dev-only-externals',
    resolveId(id) {
      if (process.env.NODE_ENV !== 'development' && id.includes('devLogin')) {
        // Return a virtual empty module so the build never bundles the file.
        return '\0dev-only-stub';
      }
    },
    load(id) {
      if (id === '\0dev-only-stub') return 'export default {}';
    },
  };
}

// ── Build stamp for "A new version of Pulse is ready" (components/UpdateBanner.jsx) ──
// `vite build` stamps the bundle with a build id (__PULSE_BUILD__) and writes the
// same id to /version.json. Open copies of Pulse compare the two and offer
// Update now when they differ. Dev server and vitest get 'dev' and never check.
const IS_BUILD = process.argv.includes('build');
const PULSE_BUILD = IS_BUILD ? (() => {
  let sha = process.env.RENDER_GIT_COMMIT || process.env.GITHUB_SHA || '';
  if (!sha) { try { sha = execSync('git rev-parse HEAD', { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(); } catch { sha = 'local'; } }
  return `${sha.slice(0, 10)}-${Date.now().toString(36)}`;
})() : 'dev';
function pulseBuildStamp() {
  return {
    name: 'pulse-build-stamp',
    apply: 'build',
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: 'version.json', source: JSON.stringify({ build: PULSE_BUILD, built_at: new Date().toISOString() }) });
    },
  };
}

export default defineConfig({
  plugins: [react(), devOnlyExternals(), pulseBuildStamp()],
  define: { __PULSE_BUILD__: JSON.stringify(PULSE_BUILD) },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
  test: {
    environment: 'jsdom',
    environmentOptions: {
      jsdom: { url: 'http://localhost' },
    },
    globals: true,
    // 1 Dec 26: the 5 s default failed a different 4–5 interaction-heavy tests on
    // every full run (5–9 s each with 127 files across 8 workers) while each
    // passed alone. A hung test still fails — at 20 s instead of 5.
    testTimeout: 20000,
    setupFiles: ['./src/__tests__/setup.js'],
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  build: {
    outDir: 'dist',
    sourcemap: false,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('node_modules/react') || id.includes('node_modules/react-dom')) {
            return 'vendor';
          }
          if (id.includes('node_modules/recharts')) {
            return 'charts';
          }
          if (id.includes('node_modules/lucide-react') || id.includes('node_modules/react-icons')) {
            return 'icons';
          }
        },
      },
    },
  },
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://localhost:5000',
        changeOrigin: true,
      },
    },
  },
});