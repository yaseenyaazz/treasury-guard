// Repair a broken published tarball: libsodium-wrappers-sumo 0.7.16 ships an
// ESM wrapper (`dist/modules-sumo-esm/libsodium-wrappers.mjs`) that imports
// `./libsodium-sumo.mjs`, but that file is missing from the tarball — it
// lives in the sibling `libsodium-sumo` package (a declared dependency of
// the wrapper). The production build works around this with a Vite alias,
// but the dev server's esbuild dependency optimizer resolves the relative
// import natively and fails on first page load. This postinstall script
// copies the real file into each wrapper's directory (top-level and the one
// nested under @meshsdk/react) whenever it is missing, so `npm install`
// (and `just frontend`'s install step) leaves a working tree.
import { copyFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const rel = "dist/modules-sumo-esm/libsodium-sumo.mjs";
const sources = [
  `../node_modules/libsodium-sumo/${rel}`,
  `../node_modules/@meshsdk/react/node_modules/libsodium-sumo/${rel}`,
];
const dests = [
  `../node_modules/libsodium-wrappers-sumo/${rel}`,
  `../node_modules/@meshsdk/react/node_modules/libsodium-wrappers-sumo/${rel}`,
];

const src = sources
  .map((s) => fileURLToPath(new URL(s, import.meta.url)))
  .find((p) => existsSync(p));
if (!src) {
  console.warn("[fix-libsodium] no libsodium-sumo source found; skipping");
  process.exit(0);
}
for (const d of dests) {
  const dest = fileURLToPath(new URL(d, import.meta.url));
  if (!existsSync(dest)) {
    copyFileSync(src, dest);
    console.log(`[fix-libsodium] copied libsodium-sumo.mjs -> ${dest}`);
  }
}
