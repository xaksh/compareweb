// Copies libarchive.js's Web Worker and WebAssembly files into public/ before dev/build.
// They cannot be bundled: the worker loads libarchive.wasm from its own folder at runtime.
// Only downloaded when someone opens a .7z or .rar archive.
import { copyFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const from = join(root, 'node_modules', 'libarchive.js', 'dist')
const to = join(root, 'public', 'vendor', 'libarchive')
mkdirSync(to, { recursive: true })
for (const name of ['worker-bundle.js', 'libarchive.wasm']) copyFileSync(join(from, name), join(to, name))
console.log(`copied libarchive worker + wasm to ${to}`)
