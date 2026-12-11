import { fileURLToPath } from "node:url";
import { nodePolyfills } from "vite-plugin-node-polyfills";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

/**
 * Resolve the polyfill plugin's own shim specifiers to absolute files.
 * The plugin injects `vite-plugin-node-polyfills/shims/<name>` imports into
 * every module that uses the Buffer/global/process globals — including the
 * off-chain sources imported from ../off-chain/src. The `resolve.alias`
 * entries below do not reliably apply to those plugin-injected imports
 * (one import from @meshsdk/core-cst kept slipping through unresolved),
 * so this `pre` plugin resolves them directly, before any other plugin.
 *
 * It also resolves `./libsodium-sumo.mjs` for the libsodium-wrappers-sumo
 * copies (top-level and the one nested under @meshsdk/react): the
 * `resolve.alias` entry below fixes the production build, but the dev
 * server's esbuild transform resolves that relative import natively and
 * ignores the alias, so the dev server fails on first page load without
 * this hook. Same missing-file story as the alias comment below.
 */
function shimResolver(): Plugin {
  const shims: Record<string, string> = {
    "vite-plugin-node-polyfills/shims/buffer": fileURLToPath(
      new URL(
        "./node_modules/vite-plugin-node-polyfills/shims/buffer/dist/index.js",
        import.meta.url,
      ),
    ),
    "vite-plugin-node-polyfills/shims/global": fileURLToPath(
      new URL(
        "./node_modules/vite-plugin-node-polyfills/shims/global/dist/index.js",
        import.meta.url,
      ),
    ),
    "vite-plugin-node-polyfills/shims/process": fileURLToPath(
      new URL(
        "./node_modules/vite-plugin-node-polyfills/shims/process/dist/index.js",
        import.meta.url,
      ),
    ),
  };
  const libsodiumSumo = fileURLToPath(
    new URL(
      "./node_modules/libsodium-sumo/dist/modules-sumo-esm/libsodium-sumo.mjs",
      import.meta.url,
    ),
  );
  // Version trap (white screen, Dec 2026): the libsodium-wrappers-sumo
  // copy nested under @meshsdk/react is 0.7.16, while the top-level copy
  // is 0.8.4. The 0.7.16 ESM wrapper does `e.ready.then(...)` with no
  // shape check and expects `e` to be the 0.7.16 instantiated Module
  // object (which carries `.ready`). The 0.8.4 file exports the raw
  // Emscripten factory function instead — it has no `.ready`. Resolve
  // the relative import from the nested 0.7.16 wrapper to the nested
  // 0.7.16 `libsodium-sumo` file, and from every other wrapper to the
  // top-level 0.8.4 file.
  const libsodiumSumoNested = fileURLToPath(
    new URL(
      "./node_modules/@meshsdk/react/node_modules/libsodium-sumo/dist/modules-sumo-esm/libsodium-sumo.mjs",
      import.meta.url,
    ),
  );
  return {
    name: "treasury-guard:shim-resolver",
    enforce: "pre",
    resolveId(id, importer) {
      if (
        id === "./libsodium-sumo.mjs" &&
        importer?.includes("libsodium-wrappers-sumo")
      ) {
        return importer.includes("@meshsdk/react/node_modules")
          ? libsodiumSumoNested
          : libsodiumSumo;
      }
      // The `resolve.alias` entry for `./libsodium-sumo.mjs` below
      // pre-resolves the import to the top-level 0.8.4 file before this
      // hook runs, so the nested 0.7.16 wrapper arrives here with the
      // absolute top-level path as `id`. Redirect it to the nested
      // 0.7.16 file (see the version-trap comment above).
      if (
        id === libsodiumSumo &&
        importer?.includes("@meshsdk/react/node_modules/libsodium-wrappers-sumo")
      ) {
        return libsodiumSumoNested;
      }
      return shims[id] ?? null;
    },
  };
}

export default defineConfig({
  plugins: [
    shimResolver(),
    react(),
    // MeshJS's core-cst bundle imports Node built-ins (`crypto`'s
    // `pbkdf2Sync`, `events`, `buffer`, `stream`) that browsers do not have.
    // Without these polyfills the production build fails at Rollup with
    // "pbkdf2Sync is not exported by __vite-browser-external".
    nodePolyfills(),
  ],
  server: {
    port: 5173,
    // Koios CORS workaround (dashboard 0 ADA, Dec 2026): Koios's public
    // tier does not send `Access-Control-Allow-Origin` on the POST
    // response, so the browser blocks direct calls to
    // `https://preprod.koios.rest/api/v1/*` (CORS). The dev server proxies
    // `/koios/*` to Koios server-side, where there is no CORS. The browser
    // calls the same-origin `/koios` path (see `createProvider` in
    // `src/config.ts`). This is dev-only: a production build has no dev
    // server, so prod falls back to the direct Koios URL (or a Demeter key).
    proxy: {
      "/koios": {
        target: "https://preprod.koios.rest/api/v1",
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/koios/, ""),
        configure: (proxy) => {
          proxy.on("proxyReq", (proxyReq) => {
            // MeshJS's KoiosProvider always sends
            // `Authorization: Bearer <token>` when given a URL base; with
            // no token that becomes the literal "Bearer undefined", which
            // Koios rejects with 403. Strip it so the proxied request is
            // an anonymous public-tier call.
            if (proxyReq.getHeader("authorization") === "Bearer undefined") {
              proxyReq.removeHeader("authorization");
            }
          });
        },
      },
    },
  },
  build: {
    // es2022 is required for top-level await: the nested
    // libsodium-wrappers-sumo 0.7.16 (under @meshsdk/react) resolves its
    // `./libsodium-sumo.mjs` import to the 0.7.16 `libsodium-sumo` file,
    // which uses top-level `await import('url')` / `await import('path')`
    // in its Node.js ESM polyfill. The default es2020 target makes the
    // esbuild transpile step reject that file. es2022 is supported by
    // every current browser (Chrome 89+, Firefox 89+, Safari 15+).
    target: "es2022",
  },
  optimizeDeps: {
    // The dev server's dependency optimizer runs its own esbuild pass
    // and does not inherit `build.target`; without this it rejects the
    // same 0.7.16 file's top-level await on startup.
    esbuildOptions: { target: "es2022" },
  },
  resolve: {
    // MeshJS version trap (dashboard 0 ADA, Dec 2026): `@meshsdk/react`
    // ships nested copies of `@meshsdk/common`, `@meshsdk/core-cst` and
    // `@meshsdk/transaction` at 1.9.0-beta.89/98, while the top level is
    // 2.0.1. Without dedupe the browser bundle can resolve the off-chain
    // code's MeshJS imports to the nested 1.9.x copies, whose
    // `scriptAddress` / `deserializeDatum` / `serializeAddressObj` behave
    // differently from 2.0.1: the treasury address derives as a base
    // address (with a stake credential) instead of the deployed enterprise
    // address, and the treasury datum decode fails, so the dashboard reads
    // an empty address and reports 0 ADA. Force a single copy (the
    // top-level 2.0.1) for the packages the off-chain code uses.
    // `@meshsdk/wallet` is deliberately NOT deduped: `@meshsdk/react`
    // imports `MeshCardanoBrowserWallet` / `MeshCardanoHeadlessWallet` /
    // `AddressType` from it, and the top-level 2.0.1 wallet does not
    // export them — deduping it breaks the dev server at startup.
    dedupe: [
      "@meshsdk/core",
      "@meshsdk/common",
      "@meshsdk/core-cst",
      "@meshsdk/transaction",
      "@meshsdk/provider",
    ],
    alias: [
      {
        // libsodium-wrappers-sumo 0.7.16 ships an ESM wrapper that imports
        // `./libsodium-sumo.mjs`, but the published tarball does not contain
        // that file — it lives in the sibling `libsodium-sumo` package (a
        // declared dependency of the wrapper). Without this alias the
        // production build fails with "Could not resolve
        // ./libsodium-sumo.mjs". The replacement is an absolute path because
        // the `libsodium-sumo` package's `exports` map does not expose the
        // subpath.
        find: "./libsodium-sumo.mjs",
        replacement: fileURLToPath(
          new URL(
            "./node_modules/libsodium-sumo/dist/modules-sumo-esm/libsodium-sumo.mjs",
            import.meta.url,
          ),
        ),
      },
    ],
  },
});
