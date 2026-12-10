import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

// Vitest bundles its own copy of Vite, whose Plugin type differs from the
// top-level vite copy that @vitejs/plugin-react is typed against. The cast
// below is only a type-level bridge; at runtime both are the same plugin.
export default defineConfig({
  plugins: [react() as never],
  test: {
    environment: "jsdom",
    setupFiles: ["./src/test-setup.ts"],
  },
});
