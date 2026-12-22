// These packages are compiled into the library. Emit their public types once
// so installing a component never pulls in a second A2UI / Zod runtime.
import { readFile, writeFile } from 'node:fs/promises'
import { rollup } from 'rollup'
import { dts } from 'rollup-plugin-dts'
import ts from 'typescript'

const entry = 'dist-lib/a2ui-types.d.ts'
await writeFile(entry, `
export type { Catalog, ComponentApi, MessageProcessor, SurfaceModel, FunctionImplementation } from '@a2ui/web_core/v0_9'
export type { ReactCatalogComponent, A2uiSurface } from '@a2ui/react'
`)
const bundle = await rollup({
  input: entry,
  plugins: [dts({
    includeExternal: ['@a2ui/react', '@a2ui/web_core'],
    compilerOptions: { moduleResolution: ts.ModuleResolutionKind.Bundler },
  })],
})
await bundle.write({ file: entry, format: 'es', paths: id => id === 'zod' ? 'zod/v3' : id })
await bundle.close()

for (const file of ['core/a2ui/registry', 'core/a2ui/surfaces', 'components/chat/OfficialA2uiRenderer']) {
  const output = `dist-lib/${file}.d.ts`
  const source = await readFile(output, 'utf8')
  await writeFile(output, source.replace(/(['"])@a2ui\/(?:react|web_core(?:\/v0_9)?)\1/g, "'../../a2ui-types.js'"))
}
