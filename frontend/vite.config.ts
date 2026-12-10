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
  return {
    name: "treasury-guard:shim-resolver",
    enforce: "pre",
    resolveId(id, importer) {
      if (
        id === "./libsodium-sumo.mjs" &&
        importer?.includes("libsodium-wrappers-sumo")
      ) {
        return libsodiumSumo;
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
  },
  resolve: {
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
