import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

const host = process.env.TAURI_DEV_HOST;
const pkg = JSON.parse(
  readFileSync(new URL("./package.json", import.meta.url), "utf8"),
) as { version: string };

export default defineConfig({
  plugins: [react()],
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
  },
  clearScreen: false,
  build: {
    rollupOptions: {
      input: {
        main: resolve(__dirname, "index.html"),
        quickNote: resolve(__dirname, "quick-note.html"),
      },
      output: {
        manualChunks(id) {
          if (!id.includes("node_modules")) return undefined;
          if (id.includes("@tiptap") || id.includes("prosemirror")) {
            return "vendor-tiptap";
          }
          if (id.includes("@codemirror") || id.includes("@lezer")) {
            // Language grammars are imported on demand by CodeTextEditor, so
            // each parser becomes its own chunk that downloads only when a
            // file needs it. The modules reachable from those chunks follow
            // them instead of landing in the eagerly loaded vendor chunk.
            const langMatch = id.match(/@codemirror[\\/]lang-([a-z]+)/);
            if (langMatch) return `lang-${langMatch[1]}`;
            if (
              id.includes("@lezer/css") ||
              id.includes("@lezer/html") ||
              id.includes("@lezer/javascript") ||
              id.includes("@lezer/python")
            ) {
              return undefined;
            }
            return "vendor-codemirror";
          }
          if (id.includes("marked") || id.includes("dompurify")) {
            return "vendor-tools";
          }
          if (id.includes("react") || id.includes("lucide-react")) {
            return "vendor-react";
          }
          return undefined;
        },
      },
    },
  },
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      ignored: ["**/src-tauri/**"],
    },
  },
});
