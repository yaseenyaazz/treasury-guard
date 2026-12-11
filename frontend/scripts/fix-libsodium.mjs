// Repair broken published tarballs for libsodium-wrappers-sumo.
//
// The ESM wrapper (`dist/modules-sumo-esm/libsodium-wrappers.mjs`)
// imports `./libsodium-sumo.mjs`, but that file is missing from the
// tarball — it lives in the sibling `libsodium-sumo` package (a declared
// dependency of the wrapper). The production build works around this
// with a Vite alias, but the dev server's esbuild dependency optimizer
// resolves the relative import natively and fails on first page load.
// This postinstall script copies the real file into each wrapper's
// directory whenever it is missing, so `npm install` (and
// `just frontend`'s install step) leaves a working tree.
//
// Version trap (white screen, Dec 2026): the copy nested under
// @meshsdk/react is libsodium-wrappers-sumo 0.7.16, while the top-level
// copy is 0.8.4. The 0.7.16 ESM wrapper does `e.ready.then(...)` with no
// shape check and expects `e` to be the 0.7.16 instantiated Module
// object (which carries `.ready`). The 0.8.4 `libsodium-sumo.mjs`
// exports the raw Emscripten factory function instead — it has no
// `.ready` — so copying the top-level file into the 0.7.16 wrapper's
// directory (or resolving it there) white-screens the app at startup
// with "Cannot read properties of undefined (reading 'then')". Each
// wrapper directory therefore gets the file from the `libsodium-sumo`
// package of the SAME version, and the copy is overwritten whenever
// the content differs (the old script's "missing only" rule silently
// kept a wrong-version copy).
import { copyFileSync, existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const rel = "dist/modules-sumo-esm/libsodium-sumo.mjs";
// [source, dest] pairs — same-version `libsodium-sumo` -> wrapper dir.
const pairs = [
  [
    `../node_modules/libsodium-sumo/${rel}`,
    `../node_modules/libsodium-wrappers-sumo/${rel}`,
  ],
  [
    `../node_modules/@meshsdk/react/node_modules/libsodium-sumo/${rel}`,
    `../node_modules/@meshsdk/react/node_modules/libsodium-wrappers-sumo/${rel}`,
  ],
];

for (const [s, d] of pairs) {
  const src = fileURLToPath(new URL(s, import.meta.url));
  const dest = fileURLToPath(new URL(d, import.meta.url));
  if (!existsSync(src)) {
    console.warn(`[fix-libsodium] source not found, skipping: ${src}`);
    continue;
  }
  if (existsSync(dest) && readFileSync(src).equals(readFileSync(dest))) {
    continue;
  }
  copyFileSync(src, dest);
  console.log(`[fix-libsodium] copied libsodium-sumo.mjs -> ${dest}`);
}
