import { a2uiZod } from "./a2ui-zod"
import path from "path"
import { readFileSync } from "node:fs"
import { defineConfig } from "vite"
import react from "@vitejs/plugin-react"
import packageJson from "./package.json" with { type: "json" }
import { a2uiAssets } from "./scripts/a2ui-assets-plugin"

const external = [
  ...Object.keys(packageJson.dependencies || {}),
  ...Object.keys(packageJson.peerDependencies || {}),
]

export default defineConfig({
  plugins: [a2uiZod(), react(), a2uiAssets(), { name: "teams-styles", generateBundle() { this.emitFile({ type: "asset", fileName: "teams.css", source: readFileSync(path.resolve(__dirname, "src/components/teams/teams.css"), "utf8") }); } }],
  build: {
    outDir: "dist-lib",
    license: { fileName: "THIRD_PARTY_LICENSES.md" },
    emptyOutDir: true,
    lib: {
      entry: {
        capabilities: path.resolve(__dirname, "src/public/capabilities.ts"),
        "chat-composer": path.resolve(__dirname, "src/public/chat-composer.ts"),
        "chat-timeline": path.resolve(__dirname, "src/public/chat-timeline.ts"),
        components: path.resolve(__dirname, "src/public/components.ts"),
        "file-preview": path.resolve(__dirname, "src/public/file-preview.ts"),
        conversation: path.resolve(__dirname, "src/public/conversation.ts"),
        hooks: path.resolve(__dirname, "src/public/hooks.ts"),
        runtime: path.resolve(__dirname, "src/public/runtime.ts"),
        styles: path.resolve(__dirname, "src/public/styles.ts"),
        types: path.resolve(__dirname, "src/public/types.ts"),
        teams: path.resolve(__dirname, "src/public/teams.ts"),
        "team-components": path.resolve(__dirname, "src/public/team-components.ts"),
        "team-execution": path.resolve(__dirname, "src/public/team-execution.ts"),
      },
      formats: ["es"],
      fileName: (_format, entryName) => `${entryName}.js`,
      cssFileName: "styles",
    },
    rollupOptions: {
      // Inline JSON assets: external ESM JSON loses import attributes in the
      // library output and cannot be imported by Node/SSR consumers.
      external: (id, importer) =>
        // Let a2uiZod resolve these imports before externalizing zod/v3.
        !(id === 'zod' && importer?.replaceAll('\\', '/').includes('/@a2ui/')) &&
        !id.endsWith('.json') && external.some((dependency) => id === dependency || id.startsWith(`${dependency}/`)),
    },
  },
})
