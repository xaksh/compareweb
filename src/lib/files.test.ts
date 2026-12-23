import { describe, expect, it } from 'vitest'
import { fromDroppedEntries, fromInputFiles, type DirEntryLike, type EntryLike, type FileEntryLike } from './files'

const file = (name: string): FileEntryLike => ({
  isFile: true, isDirectory: false, name,
  file: (ok) => ok(new File(['x'], name)),
})
// readEntries returns results in batches; emulate a batch size of 2.
const dir = (name: string, children: EntryLike[]): DirEntryLike => ({
  isFile: false, isDirectory: true, name,
  createReader: () => {
    let i = 0
    return { readEntries: (ok) => { ok(children.slice(i, i + 2)); i += 2 } }
  },
})

describe('fromDroppedEntries', () => {
  it('walks a dropped folder recursively, relative to that folder, across batches', async () => {
    const root = dir('proj', [file('a.ts'), file('b.ts'), dir('src', [file('c.ts'), dir('deep', [file('d.ts')])]), file('e.ts')])
    const out = await fromDroppedEntries([root])
    expect(out.map((f) => f.path).sort()).toEqual(['a.ts', 'b.ts', 'e.ts', 'src/c.ts', 'src/deep/d.ts'])
  })

  it('keeps names of loose dropped files and folders', async () => {
    const out = await fromDroppedEntries([file('one.txt'), dir('lib', [file('x.js')])])
    expect(out.map((f) => f.path).sort()).toEqual(['lib/x.js', 'one.txt'])
  })
})

describe('fromInputFiles', () => {
  it('strips the picked top folder from webkitRelativePath', () => {
    const f = new File(['x'], 'c.ts')
    Object.defineProperty(f, 'webkitRelativePath', { value: 'proj/src/c.ts' })
    expect(fromInputFiles([f]).map((r) => r.path)).toEqual(['src/c.ts'])
  })
})
