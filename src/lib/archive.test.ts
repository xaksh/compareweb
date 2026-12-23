import { describe, expect, it } from 'vitest'
import { ArchiveError, DEFAULT_LIMITS, isArchiveName, readArchive, safeArchivePath } from './archive'

/** Raw single-entry ZIP whose headers may lie about sizes (what an attacker can do). */
function rawZip(name: string, method: 0 | 8, data: Uint8Array, declaredSize: number): Uint8Array {
  const n = new TextEncoder().encode(name)
  const local = new DataView(new ArrayBuffer(30))
  local.setUint32(0, 0x04034b50, true); local.setUint16(8, method, true)
  local.setUint32(18, data.byteLength, true); local.setUint32(22, declaredSize, true); local.setUint16(26, n.byteLength, true)
  const central = new DataView(new ArrayBuffer(46))
  central.setUint32(0, 0x02014b50, true); central.setUint16(10, method, true)
  central.setUint32(20, data.byteLength, true); central.setUint32(24, declaredSize, true); central.setUint16(28, n.byteLength, true)
  const cdOffset = 30 + n.byteLength + data.byteLength
  const eocd = new DataView(new ArrayBuffer(22))
  eocd.setUint32(0, 0x06054b50, true); eocd.setUint16(8, 1, true); eocd.setUint16(10, 1, true)
  eocd.setUint32(12, 46 + n.byteLength, true); eocd.setUint32(16, cdOffset, true)
  const parts = [new Uint8Array(local.buffer), n, data, new Uint8Array(central.buffer), n, new Uint8Array(eocd.buffer)]
  const out = new Uint8Array(parts.reduce((s, p) => s + p.byteLength, 0))
  let pos = 0
  for (const p of parts) { out.set(p, pos); pos += p.byteLength }
  return out
}

/** Builds a tar header by hand (for cases makeTar does not cover). */
function tarHeader(fields: { name: string; size: string; type?: string; magic?: string; prefixArea?: string }): Uint8Array {
  const enc = new TextEncoder()
  const h = new Uint8Array(512)
  h.set(enc.encode(fields.name), 0)
  h.set(enc.encode(fields.size), 124)
  h[156] = (fields.type ?? '0').charCodeAt(0)
  h.set(enc.encode(fields.magic ?? 'ustar\x0000'), 257)
  if (fields.prefixArea) h.set(enc.encode(fields.prefixArea), 345)
  h.fill(0x20, 148, 156)
  let sum = 0
  for (const b of h) sum += b
  h.set(enc.encode(sum.toString(8).padStart(6, '0') + '\0 '), 148)
  return h
}
const concat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((s, p) => s + p.byteLength, 0))
  let pos = 0
  for (const p of parts) { out.set(p, pos); pos += p.byteLength }
  return out
}
const block = (text: string) => { const b = new Uint8Array(Math.ceil(text.length / 512) * 512 || 512); b.set(new TextEncoder().encode(text)); return b }

async function compress(data: Uint8Array, format: 'deflate-raw' | 'gzip'): Promise<Uint8Array> {
  const stream = new Blob([data as BlobPart]).stream().pipeThrough(new CompressionStream(format))
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    if (value) chunks.push(value)
  }
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.byteLength, 0))
  let offset = 0
  for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.byteLength }
  return out
}

interface ZipEntry { name: string; data: string; method?: 0 | 8; encrypted?: boolean }

async function makeZip(entries: ZipEntry[]): Promise<Uint8Array> {
  const encoder = new TextEncoder()
  const locals: Uint8Array[] = []
  const centrals: Uint8Array[] = []
  let offset = 0
  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name)
    const raw = encoder.encode(entry.data)
    const method = entry.method ?? 0
    const stored = method === 8 ? await compress(raw, 'deflate-raw') : raw
    const local = new DataView(new ArrayBuffer(30))
    local.setUint32(0, 0x04034b50, true)
    local.setUint16(4, 20, true)
    local.setUint16(6, entry.encrypted ? 1 : 0, true)
    local.setUint16(8, method, true)
    local.setUint32(14, stored.byteLength, true)
    local.setUint32(18, raw.byteLength, true)
    local.setUint16(26, nameBytes.byteLength, true)
    locals.push(new Uint8Array(local.buffer), nameBytes, stored)
    const central = new DataView(new ArrayBuffer(46))
    central.setUint32(0, 0x02014b50, true)
    central.setUint16(4, 20, true)
    central.setUint16(6, 20, true)
    central.setUint16(8, entry.encrypted ? 1 : 0, true)
    central.setUint16(10, method, true)
    central.setUint32(20, stored.byteLength, true)
    central.setUint32(24, raw.byteLength, true)
    central.setUint16(28, nameBytes.byteLength, true)
    central.setUint32(42, offset, true)
    centrals.push(new Uint8Array(central.buffer), nameBytes)
    offset += 30 + nameBytes.byteLength + stored.byteLength
  }
  const cdOffset = offset
  const cdSize = centrals.reduce((n, c) => n + c.byteLength, 0)
  const eocd = new DataView(new ArrayBuffer(22))
  eocd.setUint32(0, 0x06054b50, true)
  eocd.setUint16(8, entries.length, true)
  eocd.setUint16(10, entries.length, true)
  eocd.setUint32(12, cdSize, true)
  eocd.setUint32(16, cdOffset, true)
  const parts = [...locals, ...centrals, new Uint8Array(eocd.buffer)]
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0))
  let pos = 0
  for (const part of parts) { out.set(part, pos); pos += part.byteLength }
  return out
}

interface TarEntry { name: string; data: string; type?: string }

function makeTar(entries: TarEntry[]): Uint8Array {
  const encoder = new TextEncoder()
  const parts: Uint8Array[] = []
  for (const entry of entries) {
    const data = encoder.encode(entry.data)
    const header = new Uint8Array(512)
    const write = (text: string, start: number, max: number) => {
      const bytes = encoder.encode(text).subarray(0, max)
      header.set(bytes, start)
      for (let i = start + bytes.byteLength; i < start + max; i++) header[i] = 0
    }
    write(entry.name, 0, 100)
    write('0000644', 100, 8)
    write('0000000', 108, 8)
    write('0000000', 116, 8)
    write(data.byteLength.toString(8).padStart(11, '0') + ' ', 124, 12)
    header.fill(0x20, 148, 156)
    header[156] = entry.type?.charCodeAt(0) ?? 0x30
    write('ustar\0' + '00', 257, 8)
    let checksum = 0
    for (const b of header) checksum += b
    write(checksum.toString(8).padStart(6, '0') + '\0 ', 148, 8)
    parts.push(header)
    parts.push(data)
    const pad = (512 - (data.byteLength % 512)) % 512
    if (pad) parts.push(new Uint8Array(pad))
  }
  parts.push(new Uint8Array(1024))
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0))
  let pos = 0
  for (const part of parts) { out.set(part, pos); pos += part.byteLength }
  return out
}

const toFile = (bytes: Uint8Array, name: string) => new File([bytes as BlobPart], name)

describe('readArchive', () => {
  it('reads stored and deflated zip entries with nested folders', async () => {
    const zip = await makeZip([
      { name: 'src/a.txt', data: 'hello' },
      { name: 'src/nested/b.txt', data: 'world', method: 8 },
    ])
    const result = await readArchive(toFile(zip, 'test.zip'))
    expect(result.files.map((f) => f.path).sort()).toEqual(['a.txt', 'nested/b.txt'])
    expect(result.root).toBe('src')
    expect(await result.files.find((f) => f.path === 'nested/b.txt')!.file.text()).toBe('world')
    expect(result.skipped).toEqual([])
  })

  it('treats jar like zip', async () => {
    const zip = await makeZip([{ name: 'Main.class', data: 'bytes' }])
    const result = await readArchive(toFile(zip, 'app.JAR'))
    expect(result.files.map((f) => f.path)).toEqual(['Main.class'])
  })

  it('skips path traversal, absolute and encrypted zip entries', async () => {
    const zip = await makeZip([
      { name: '../evil.txt', data: 'x' },
      { name: '/abs.txt', data: 'x' },
      { name: 'secret.txt', data: 'x', encrypted: true },
      { name: 'good.txt', data: 'ok' },
    ])
    const result = await readArchive(toFile(zip, 'test.zip'))
    expect(result.files.map((f) => f.path)).toEqual(['good.txt'])
    expect(result.skipped).toEqual([
      { path: '../evil.txt', reason: 'unsafe path' },
      { path: '/abs.txt', reason: 'unsafe path' },
      { path: 'secret.txt', reason: 'encrypted' },
    ])
  })

  it('reads tar and tar.gz', async () => {
    const tar = makeTar([
      { name: 'a.txt', data: 'hello' },
      { name: 'dir/b.txt', data: 'world' },
    ])
    expect((await readArchive(toFile(tar, 'test.tar'))).files.map((f) => f.path).sort()).toEqual(['a.txt', 'dir/b.txt'])
    const gz = await compress(tar, 'gzip')
    const result = await readArchive(toFile(gz, 'test.tar.gz'))
    expect(result.files.map((f) => f.path).sort()).toEqual(['a.txt', 'dir/b.txt'])
    expect(await result.files.find((f) => f.path === 'a.txt')!.file.text()).toBe('hello')
  })

  it('reads GNU long names in tar', async () => {
    const longName = `deep/${'x'.repeat(120)}.txt`
    const tar = makeTar([
      { name: '././@LongLink', data: `${longName}\0`, type: 'L' },
      { name: 'placeholder', data: 'long' },
      { name: 'top.txt', data: 't' },
    ])
    const result = await readArchive(toFile(tar, 'test.tar'))
    expect(result.files.map((f) => f.path)).toEqual([longName, 'top.txt'])
    expect(await result.files[0]!.file.text()).toBe('long')
  })

  it('skips tar symlinks', async () => {
    const tar = makeTar([
      { name: 'real.txt', data: 'data' },
      { name: 'link', data: '', type: '2' },
    ])
    const result = await readArchive(toFile(tar, 'test.tar'))
    expect(result.files.map((f) => f.path)).toEqual(['real.txt'])
    expect(result.skipped).toEqual([{ path: 'link', reason: 'link or special file' }])
  })

  it('rejects a file that is not an archive', async () => {
    await expect(readArchive(toFile(new TextEncoder().encode('not a zip'), 'bad.zip'))).rejects.toThrow(ArchiveError)
    await expect(readArchive(toFile(new TextEncoder().encode('hello'), 'notes.txt'))).rejects.toThrow(ArchiveError)
  })

  it('stops a decompression bomb at the size limit', async () => {
    const zip = await makeZip([{ name: 'big.bin', data: 'x'.repeat(5 * 1024 * 1024), method: 8 }])
    const result = await readArchive(toFile(zip, 'bomb.zip'), { ...DEFAULT_LIMITS, maxFileBytes: 1024 * 1024 })
    expect(result.files).toEqual([])
    expect(result.skipped).toEqual([{ path: 'big.bin', reason: 'too large' }])
  })

  it('enforces the entry limit', async () => {
    const zip = await makeZip([
      { name: 'a.txt', data: '1' },
      { name: 'b.txt', data: '2' },
    ])
    await expect(readArchive(toFile(zip, 'test.zip'), { ...DEFAULT_LIMITS, maxEntries: 1 })).rejects.toThrow('Archive has too many entries')
  })
})

describe('readArchive hardening', () => {
  it('stops a deflate bomb that lies about its size', async () => {
    const zeros = await compress(new Uint8Array(5 * 1024 * 1024), 'deflate-raw')
    const zip = rawZip('bomb.bin', 8, zeros, 10)
    await expect(readArchive(toFile(zip, 'bomb.zip'), { ...DEFAULT_LIMITS, maxFileBytes: 1024 * 1024 }))
      .rejects.toThrow('Archive is too large to open safely')
  })

  it('limits stored zip entries by their real size', async () => {
    const zip = rawZip('liar.txt', 0, new Uint8Array(2 * 1024 * 1024), 0)
    const result = await readArchive(toFile(zip, 'liar.zip'), { ...DEFAULT_LIMITS, maxFileBytes: 1024 * 1024 })
    expect(result.files).toEqual([])
    expect(result.skipped).toEqual([{ path: 'liar.txt', reason: 'too large' }])
  })

  it('refuses an archive file bigger than the total limit before reading it', async () => {
    const zip = await makeZip([{ name: 'a.txt', data: 'x'.repeat(2000) }])
    await expect(readArchive(toFile(zip, 'big.zip'), { ...DEFAULT_LIMITS, maxTotalBytes: 1000 }))
      .rejects.toThrow('Archive is too large to open safely')
  })

  it('strips a single shared top-level folder', async () => {
    const zip = await makeZip([
      { name: 'app-1.2/README.md', data: 'r' },
      { name: 'app-1.2/src/main.ts', data: 'm' },
      { name: 'app-1.2/../escape.txt', data: 'x' },
    ])
    const result = await readArchive(toFile(zip, 'app-1.2.zip'))
    expect(result.root).toBe('app-1.2')
    expect(result.files.map((f) => f.path).sort()).toEqual(['README.md', 'src/main.ts'])
    expect(result.skipped).toEqual([{ path: 'app-1.2/../escape.txt', reason: 'unsafe path' }])
  })

  it('keeps paths when entries do not share one top folder', async () => {
    const zip = await makeZip([{ name: 'a/x.txt', data: '1' }, { name: 'b/y.txt', data: '2' }])
    const result = await readArchive(toFile(zip, 'mixed.zip'))
    expect(result.root).toBeUndefined()
    expect(result.files.map((f) => f.path).sort()).toEqual(['a/x.txt', 'b/y.txt'])
  })

  it('skips duplicate paths', async () => {
    const zip = await makeZip([{ name: 'a.txt', data: 'first' }, { name: './a.txt', data: 'second' }, { name: 'b.txt', data: 'b' }])
    const result = await readArchive(toFile(zip, 'dup.zip'))
    expect(result.files.map((f) => f.path)).toEqual(['a.txt', 'b.txt'])
    expect(await result.files[0]!.file.text()).toBe('first')
    expect(result.skipped).toEqual([{ path: 'a.txt', reason: 'duplicate path' }])
  })

  it('uses the tar prefix field only in POSIX headers', async () => {
    const tar = concat(
      tarHeader({ name: 'gnu.txt', size: '00000000001', magic: 'ustar  \0', prefixArea: '14341515224' }), block('g'),
      tarHeader({ name: 'posix.txt', size: '00000000001', prefixArea: 'dir' }), block('p'),
      new Uint8Array(1024),
    )
    const result = await readArchive(toFile(tar, 'mixed.tar'))
    expect(result.files.map((f) => f.path)).toEqual(['gnu.txt', 'dir/posix.txt'])
  })

  it('reads non-ASCII pax paths', async () => {
    const path = 'lib/résumé-日本.txt'
    const recBody = ` path=${path}\n`
    const bodyBytes = new TextEncoder().encode(recBody).byteLength
    let len = bodyBytes + String(bodyBytes).length
    if (String(len).length !== String(bodyBytes).length) len = bodyBytes + String(len).length
    const rec = `${len}${recBody}`
    const recBytes = new TextEncoder().encode(rec)
    const tar = concat(
      tarHeader({ name: 'PaxHeader', size: recBytes.byteLength.toString(8).padStart(11, '0'), type: 'x' }), block(rec),
      tarHeader({ name: 'short-name.txt', size: '00000000002' }), block('hi'),
      tarHeader({ name: 'global', size: '00000000000', type: 'g' }),
      tarHeader({ name: 'top.txt', size: '00000000001' }), block('t'),
      new Uint8Array(1024),
    )
    const result = await readArchive(toFile(tar, 'pax.tar'))
    expect(result.files.map((f) => f.path)).toEqual([path, 'top.txt'])
    expect(result.skipped).toEqual([])
  })

  it('rejects a tar entry with an unreadable size', async () => {
    const h = tarHeader({ name: 'huge.bin', size: '00000000000' })
    h[124] = 0x80 // GNU base-256 size marker
    await expect(readArchive(toFile(concat(h, new Uint8Array(1024)), 'huge.tar'))).rejects.toThrow(ArchiveError)
  })
})

describe('safeArchivePath', () => {
  it('safeArchivePath normalises and rejects unsafe paths', () => {
    expect(safeArchivePath('./src//a.txt')).toBe('src/a.txt')
    expect(safeArchivePath('src/./a.txt')).toBe('src/a.txt')
    expect(safeArchivePath('src\\nested\\a.txt')).toBe('src/nested/a.txt')
    expect(safeArchivePath('../evil.txt')).toBeNull()
    expect(safeArchivePath('a/../../evil.txt')).toBeNull()
    expect(safeArchivePath('/abs.txt')).toBeNull()
    expect(safeArchivePath('C:/evil.txt')).toBeNull()
    expect(safeArchivePath('')).toBeNull()
    expect(safeArchivePath('dir/')).toBeNull()
    expect(safeArchivePath('a\0b.txt')).toBeNull()
  })
})

describe('isArchiveName', () => {
  it('isArchiveName recognises supported extensions only', () => {
    expect(isArchiveName('a.zip')).toBe(true)
    expect(isArchiveName('a.JAR')).toBe(true)
    expect(isArchiveName('a.war')).toBe(true)
    expect(isArchiveName('a.ear')).toBe(true)
    expect(isArchiveName('a.tar')).toBe(true)
    expect(isArchiveName('a.TAR.GZ')).toBe(true)
    expect(isArchiveName('a.tgz')).toBe(true)
    expect(isArchiveName('a.gz')).toBe(false)
    expect(isArchiveName('a.zipx')).toBe(false)
    expect(isArchiveName('a.7z')).toBe(false)
    expect(isArchiveName('archive')).toBe(false)
  })
})
