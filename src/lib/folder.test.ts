import { afterEach, describe, expect, it, vi } from 'vitest'
import { BIG_FILE, HASH_LIMIT, TEXT_LIMIT, compareFolders, hashFile, planRow, readText, scanFiles, type FolderEntry } from './folder'

const scan = (files: Record<string, [string, number]>, trustDates = true) => scanFiles(
  Object.entries(files).map(([path, [text, t]]) => ({ path, file: new File([text], path.split('/').pop()!, { lastModified: t }) })),
  { trustDates },
)

const entry = (path: string, size: number, lastModified: number | null): FolderEntry => ({
  path, size, lastModified, file: new File([], path.split('/').pop()!), binary: false,
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('scanFiles', () => {
  it('scanFiles reads no contents and keeps metadata', () => {
    const textSpy = vi.spyOn(File.prototype, 'text').mockImplementation(async function (this: File) { return '' })
    const bufferSpy = vi.spyOn(File.prototype, 'arrayBuffer').mockImplementation(async function (this: File) { return new ArrayBuffer(0) })
    const files = scan({ 'src/a.txt': ['hello', 42], 'img/x.png': ['bytes', 7] })
    expect(textSpy).not.toHaveBeenCalled()
    expect(bufferSpy).not.toHaveBeenCalled()
    const a = files.get('src/a.txt')!
    expect(a.size).toBe(5)
    expect(a.lastModified).toBe(42)
    expect(a.binary).toBe(false)
    expect(a.file.name).toBe('a.txt')
    expect(files.get('img/x.png')!.binary).toBe(true)
  })

  it('scanFiles drops dates when they cannot be trusted', () => {
    const files = scan({ 'a.txt': ['hello', 42] }, false)
    expect(files.get('a.txt')!.lastModified).toBeNull()
    expect(files.get('a.txt')!.size).toBe(5)
  })
})

describe('planRow', () => {
  it('planRow: different size is changed without reading', () => {
    expect(planRow(entry('a.txt', 3, 1), entry('a.txt', 4, 1), 'content')).toEqual({ status: 'changed', decidedBy: 'size' })
    expect(planRow(entry('a.txt', 3, 1), entry('a.txt', 4, 1), 'quick')).toEqual({ status: 'changed', decidedBy: 'size' })
  })

  it('planRow: two empty files are the same', () => {
    expect(planRow(entry('a.txt', 0, 1), entry('a.txt', 0, 2), 'content')).toEqual({ status: 'same', decidedBy: 'size' })
  })

  it('planRow: quick mode trusts equal size and date', () => {
    expect(planRow(entry('a.txt', 3, 9), entry('a.txt', 3, 9), 'quick')).toEqual({ status: 'same', decidedBy: 'date' })
  })

  it('planRow: content mode never trusts dates', () => {
    expect(planRow(entry('a.txt', 3, 9), entry('a.txt', 3, 9), 'content')).toBe('hash')
  })

  it('planRow: quick mode cannot use missing dates', () => {
    expect(planRow(entry('a.txt', 3, null), entry('a.txt', 3, null), 'quick')).toBe('hash')
    expect(planRow(entry('a.txt', 3, 9), entry('a.txt', 3, null), 'quick')).toBe('hash')
  })

  it('planRow: files over the hash limit are unchecked', () => {
    expect(planRow(entry('big.bin', HASH_LIMIT + 1, 1), entry('big.bin', HASH_LIMIT + 1, 2), 'content')).toEqual({ status: 'unchecked', decidedBy: null })
  })
})

describe('compareFolders', () => {
  it('compareFolders content mode hashes only same-size pairs', async () => {
    let calls = 0
    const hasher = async (f: File) => { calls++; return hashFile(f) }
    const left = scan({ 'a.txt': ['hello', 1], 'b.txt': ['abc', 1], 'c.txt': ['xyz', 1], 'only-left.txt': ['l', 1] })
    const right = scan({ 'a.txt': ['hello', 2], 'b.txt': ['abcd', 1], 'c.txt': ['xyw', 1], 'only-right.txt': ['r', 1] })
    const result = await compareFolders(left, right, 'content', { hasher })
    const byPath = new Map(result.rows.map((r) => [r.path, r]))
    expect(byPath.get('a.txt')).toMatchObject({ status: 'same', decidedBy: 'content' })
    expect(byPath.get('b.txt')).toMatchObject({ status: 'changed', decidedBy: 'size' })
    expect(byPath.get('c.txt')).toMatchObject({ status: 'changed', decidedBy: 'content' })
    expect(byPath.get('only-left.txt')).toMatchObject({ status: 'removed', decidedBy: null })
    expect(byPath.get('only-right.txt')).toMatchObject({ status: 'added', decidedBy: null })
    expect(calls).toBe(6)
    expect(result.stats.bySize).toBe(1)
    expect(result.stats.hashed).toBe(6)
    expect(result.stats.bytesRead).toBe(5 + 5 + 3 + 3 + 1 + 1)
  })

  it('compareFolders quick mode skips equal size and date', async () => {
    let calls = 0
    const hasher = async (f: File) => { calls++; return hashFile(f) }
    const left = scan({ 'a.txt': ['aaa', 1], 'b.txt': ['bbb', 1], 'c.txt': ['ccc', 1], 'd.txt': ['ddd', 1] })
    const right = scan({ 'a.txt': ['aaa', 1], 'b.txt': ['bbb', 1], 'c.txt': ['ccc', 1], 'd.txt': ['xxx', 2] })
    const result = await compareFolders(left, right, 'quick', { hasher })
    const byPath = new Map(result.rows.map((r) => [r.path, r]))
    expect(byPath.get('a.txt')).toMatchObject({ status: 'same', decidedBy: 'date' })
    expect(byPath.get('b.txt')).toMatchObject({ status: 'same', decidedBy: 'date' })
    expect(byPath.get('c.txt')).toMatchObject({ status: 'same', decidedBy: 'date' })
    expect(byPath.get('d.txt')).toMatchObject({ status: 'changed', decidedBy: 'content' })
    expect(calls).toBe(2)
    expect(result.stats.byDate).toBe(3)
  })

  it('compareFolders does not hash the same file twice', async () => {
    let calls = 0
    const hasher = async (f: File) => { calls++; return hashFile(f) }
    const left = scan({ 'a.txt': ['hello', 1], 'b.txt': ['world', 1] })
    const right = scan({ 'a.txt': ['hello', 1], 'b.txt': ['wrld!', 1] })
    await compareFolders(left, right, 'content', { hasher })
    const before = calls
    expect(before).toBe(4)
    await compareFolders(left, right, 'content', { hasher })
    expect(calls).toBe(before)
  })

  it('compareFolders limits concurrent hashing', async () => {
    let inFlight = 0
    let max = 0
    const hasher = async (f: File) => {
      inFlight++
      max = Math.max(max, inFlight)
      await new Promise((r) => setTimeout(r, 5))
      inFlight--
      return hashFile(f)
    }
    const leftFiles: Record<string, [string, number]> = {}
    const rightFiles: Record<string, [string, number]> = {}
    for (let i = 0; i < 10; i++) {
      leftFiles[`f${i}.txt`] = [`content-${i}`, 1]
      rightFiles[`f${i}.txt`] = [`content-${i}`, 1]
    }
    await compareFolders(scan(leftFiles), scan(rightFiles), 'content', { hasher, concurrency: 3 })
    expect(max).toBeLessThanOrEqual(3)
  })

  it('compareFolders reports progress and can be aborted', async () => {
    const progress: [number, number][] = []
    const left = scan({ 'a.txt': ['aaa', 1], 'b.txt': ['bbb', 1] })
    const right = scan({ 'a.txt': ['aaa', 1], 'b.txt': ['bbb', 1] })
    await compareFolders(left, right, 'content', { onProgress: (done, total) => progress.push([done, total]) })
    expect(progress).toEqual([[1, 2], [2, 2]])

    const controller = new AbortController()
    controller.abort()
    await expect(compareFolders(
      scan({ 'a.txt': ['aaa', 1] }),
      scan({ 'a.txt': ['aaa', 1] }),
      'content',
      { signal: controller.signal },
    )).rejects.toBeInstanceOf(DOMException)
  })
})

describe('move detection', () => {
  it('detects a moved file by content', async () => {
    const left = scan({ 'old/a.txt': ['hello', 1], 'keep.txt': ['same', 1] })
    const right = scan({ 'new/a.txt': ['hello', 2], 'keep.txt': ['same', 2] })
    const result = await compareFolders(left, right, 'content')
    expect(result.rows.map((r) => r.path)).toEqual(['keep.txt', 'new/a.txt'])
    expect(result.rows.find((r) => r.path === 'new/a.txt')).toMatchObject({
      status: 'moved', decidedBy: 'content', movedFrom: 'old/a.txt',
    })
    expect(result.rows.find((r) => r.path === 'new/a.txt')!.left!.path).toBe('old/a.txt')
    expect(result.stats.moved).toBe(1)
  })

  it('pairs multiple identical moves one-to-one', async () => {
    const left = scan({ 'a.txt': ['same', 1], 'b.txt': ['same', 1], 'c.txt': ['same', 1] })
    const right = scan({ 'x.txt': ['same', 2], 'y.txt': ['same', 2] })
    const result = await compareFolders(left, right, 'content')
    const moved = result.rows.filter((r) => r.status === 'moved')
    expect(moved).toHaveLength(2)
    expect(moved.map((r) => [r.movedFrom, r.path])).toEqual([['a.txt', 'x.txt'], ['b.txt', 'y.txt']])
    expect(result.rows.find((r) => r.path === 'c.txt')!.status).toBe('removed')
    expect(result.stats.moved).toBe(2)
  })

  it('does not pair files with different content', async () => {
    const left = scan({ 'old.txt': ['aaaa', 1] })
    const right = scan({ 'new.txt': ['bbbb', 2] })
    const result = await compareFolders(left, right, 'content')
    expect(result.rows.map((r) => r.status).sort()).toEqual(['added', 'removed'])
    expect(result.stats.moved).toBe(0)
  })

  it('move detection can be turned off', async () => {
    const left = scan({ 'old.txt': ['hello', 1] })
    const right = scan({ 'new.txt': ['hello', 2] })
    const result = await compareFolders(left, right, 'content', { detectMoves: false })
    expect(result.rows.map((r) => r.status).sort()).toEqual(['added', 'removed'])
    expect(result.stats.moved).toBe(0)
  })

  it('move detection ignores empty files', async () => {
    const left = scan({ 'old.txt': ['', 1] })
    const right = scan({ 'new.txt': ['', 2] })
    const result = await compareFolders(left, right, 'content')
    expect(result.rows.map((r) => r.status).sort()).toEqual(['added', 'removed'])
    expect(result.stats.moved).toBe(0)
    expect(result.stats.hashed).toBe(0)
  })
})

describe('hashFile / readText', () => {
  it('hashFile hashes bytes, so binary files compare', async () => {
    const a = new File([new Uint8Array([0, 1, 2, 255])], 'x.png')
    const b = new File([new Uint8Array([0, 1, 2, 254])], 'x.png')
    expect(await hashFile(a)).not.toBe(await hashFile(b))
    expect(await hashFile(a)).toBe(await hashFile(a))
    const result = await compareFolders(scanFiles([{ path: 'x.png', file: a }], { trustDates: false }), scanFiles([{ path: 'x.png', file: b }], { trustDates: false }), 'content')
    expect(result.rows[0]).toMatchObject({ status: 'changed', decidedBy: 'content' })
  })

  it('readText skips binary and large files', async () => {
    expect(await readText(undefined)).toBeNull()
    const text = scan({ 'a.txt': ['hello', 1] }).get('a.txt')!
    expect(await readText(text)).toBe('hello')
    const binary = scan({ 'x.png': ['bytes', 1] }).get('x.png')!
    expect(await readText(binary)).toBeNull()
    const large: FolderEntry = { ...text, size: TEXT_LIMIT + 1 }
    expect(await readText(large)).toBeNull()
  })
})

describe('review hardening', () => {
  it('a file that cannot be read is reported on its row, not fatal', async () => {
    const left = scan({ 'ok.txt': ['same', 1], 'bad.txt': ['aaaa', 1] })
    const right = scan({ 'ok.txt': ['same', 2], 'bad.txt': ['bbbb', 2] })
    const badFile = right.get('bad.txt')!.file
    const hasher = async (f: File) => {
      if (f === badFile) throw new DOMException('The file changed on disk', 'NotReadableError')
      return hashFile(f)
    }
    const res = await compareFolders(left, right, 'content', { hasher })
    const bad = res.rows.find((r) => r.path === 'bad.txt')!
    expect(bad.status).toBe('unchecked')
    expect(bad.error).toBe('The file changed on disk')
    expect(res.rows.find((r) => r.path === 'ok.txt')!.status).toBe('same')
    expect(res.stats.unchecked).toBe(1)
  })

  it('hashes big files one at a time', async () => {
    const big = (tag: string) => {
      const f = new File(['x'], tag)
      Object.defineProperty(f, 'size', { value: BIG_FILE + 1 })
      return f
    }
    const entry = (path: string, file: File): FolderEntry => ({ path, size: file.size, lastModified: null, file, binary: false })
    const left = new Map<string, FolderEntry>()
    const right = new Map<string, FolderEntry>()
    for (let i = 0; i < 4; i++) {
      left.set(`f${i}`, entry(`f${i}`, big(`l${i}`)))
      right.set(`f${i}`, entry(`f${i}`, big(`r${i}`)))
    }
    let inFlight = 0
    let max = 0
    const hasher = async (f: File) => {
      inFlight++; max = Math.max(max, inFlight)
      await new Promise((r) => setTimeout(r, 5))
      inFlight--
      return f.name.slice(1)
    }
    const res = await compareFolders(left, right, 'content', { hasher, concurrency: 4 })
    expect(max).toBe(1)
    expect(res.rows.every((r) => r.status === 'same')).toBe(true)
  })
})

