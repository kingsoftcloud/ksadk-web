import type { Plugin } from 'vite';

// A2UI 0.13 inspects Zod 3's _def.typeName for child links and approvals.
// Resolve only its own imports to the compatibility entry of the patched
// Zod package. AG-UI, Teams and application code retain the default entry.
export function a2uiZod(): Plugin {
  return {
    name: 'a2ui-zod-compat',
    enforce: 'pre',
    config: () => ({
      optimizeDeps: {
        exclude: ['@a2ui/web_core', '@a2ui/react', '@a2ui/markdown-it'],
        include: ['@a2ui/web_core > validate-color'],
      },
      ssr: { noExternal: [/^@a2ui\//] },
    }),
    resolveId(id, importer) {
      if (id === 'zod' && importer?.replaceAll('\\', '/').includes('/@a2ui/')) {
        return this.resolve('zod/v3', importer, { skipSelf: true });
      }
    },
  };
}
