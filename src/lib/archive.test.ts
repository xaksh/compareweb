import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ArchiveError, BOMB_MIN_BYTES, DEFAULT_LIMITS, checkRatio, LIMIT_PRESETS, PRESET_ORDER, isArchiveName, largerPresets, readArchive, safeArchivePath } from './archive'
import { currentOpener, repairName, setLibarchiveOpener, type LibarchiveOpener, type LibarchiveReader } from './libarchive'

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

interface ZipEntry { name: string; data: string | Uint8Array; method?: 0 | 8; encrypted?: boolean }

async function makeZip(entries: ZipEntry[]): Promise<Uint8Array> {
  const encoder = new TextEncoder()
  const locals: Uint8Array[] = []
  const centrals: Uint8Array[] = []
  let offset = 0
  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name)
    const raw = typeof entry.data === 'string' ? encoder.encode(entry.data) : entry.data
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

async function makeZip64(entries: ZipEntry[], options: { hugeEntries?: boolean } = {}): Promise<Uint8Array> {
  const encoder = new TextEncoder()
  const locals: Uint8Array[] = []
  const centrals: Uint8Array[] = []
  let offset = 0
  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name)
    const raw = typeof entry.data === 'string' ? encoder.encode(entry.data) : entry.data
    const method = entry.method ?? 0
    const stored = method === 8 ? await compress(raw, 'deflate-raw') : raw
    const local = new DataView(new ArrayBuffer(30))
    local.setUint32(0, 0x04034b50, true)
    local.setUint16(4, 20, true)
    local.setUint16(8, method, true)
    local.setUint32(14, stored.byteLength, true)
    local.setUint32(18, raw.byteLength, true)
    local.setUint16(26, nameBytes.byteLength, true)
    locals.push(new Uint8Array(local.buffer), nameBytes, stored)
    const extra = new DataView(new ArrayBuffer(28))
    extra.setUint16(0, 0x0001, true); extra.setUint16(2, 24, true)
    extra.setBigUint64(4, BigInt(raw.byteLength), true)
    extra.setBigUint64(12, BigInt(stored.byteLength), true)
    extra.setBigUint64(20, BigInt(offset), true)
    const central = new DataView(new ArrayBuffer(46))
    central.setUint32(0, 0x02014b50, true)
    central.setUint16(4, 20, true); central.setUint16(6, 20, true); central.setUint16(10, method, true)
    central.setUint32(20, 0xffffffff, true); central.setUint32(24, 0xffffffff, true)
    central.setUint16(28, nameBytes.byteLength, true); central.setUint16(30, 28, true)
    central.setUint32(42, 0xffffffff, true)
    centrals.push(new Uint8Array(central.buffer), nameBytes, new Uint8Array(extra.buffer))
    offset += 30 + nameBytes.byteLength + stored.byteLength
  }
  const cdOffset = offset
  const cdSize = centrals.reduce((n, c) => n + c.byteLength, 0)
  const zip64 = new DataView(new ArrayBuffer(56))
  zip64.setUint32(0, 0x06064b50, true)
  zip64.setBigUint64(4, 44n, true)
  zip64.setBigUint64(24, options.hugeEntries ? (1n << 53n) : BigInt(entries.length), true)
  zip64.setBigUint64(32, options.hugeEntries ? (1n << 53n) : BigInt(entries.length), true)
  zip64.setBigUint64(40, BigInt(cdSize), true)
  zip64.setBigUint64(48, BigInt(cdOffset), true)
  const locator = new DataView(new ArrayBuffer(20))
  locator.setUint32(0, 0x07064b50, true)
  locator.setBigUint64(8, BigInt(cdOffset + cdSize), true)
  locator.setUint32(16, 1, true)
  const eocd = new DataView(new ArrayBuffer(22))
  eocd.setUint32(0, 0x06054b50, true)
  eocd.setUint16(8, 0xffff, true); eocd.setUint16(10, 0xffff, true)
  eocd.setUint32(12, 0xffffffff, true); eocd.setUint32(16, 0xffffffff, true)
  const parts = [...locals, ...centrals, new Uint8Array(zip64.buffer), new Uint8Array(locator.buffer), new Uint8Array(eocd.buffer)]
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0))
  let pos = 0
  for (const part of parts) { out.set(part, pos); pos += part.byteLength }
  return out
}

function makeAr(members: { name: string; data: Uint8Array }[]): Uint8Array {
  const encoder = new TextEncoder()
  const parts: Uint8Array[] = [encoder.encode('!<arch>\n')]
  for (const member of members) {
    const header = new Uint8Array(60)
    const fill = (text: string, start: number, width: number) => {
      const bytes = encoder.encode(text).subarray(0, width)
      header.set(bytes, start)
      header.fill(0x20, start + bytes.byteLength, start + width)
    }
    fill(member.name, 0, 16)
    fill('0', 16, 12); fill('0', 28, 6); fill('0', 34, 6); fill('100644', 40, 8)
    fill(String(member.data.byteLength), 48, 10)
    header[58] = 0x60; header[59] = 0x0a
    parts.push(header, member.data)
    if (member.data.byteLength % 2 === 1) parts.push(new Uint8Array([0x0a]))
  }
  return concat(...parts)
}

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

describe('archives part 2', () => {
  it('reads ZIP64 archives', async () => {
    const zip = await makeZip64([
      { name: 'a.txt', data: 'hello' },
      { name: 'b.txt', data: 'world', method: 8 },
    ])
    const result = await readArchive(toFile(zip, 'test.zip'))
    expect(result.files.map((f) => f.path).sort()).toEqual(['a.txt', 'b.txt'])
    expect(await result.files.find((f) => f.path === 'b.txt')!.file.text()).toBe('world')
  })

  it('rejects ZIP64 values beyond the safe integer range', async () => {
    const zip = await makeZip64([{ name: 'a.txt', data: 'hello' }], { hugeEntries: true })
    await expect(readArchive(toFile(zip, 'test.zip'))).rejects.toThrow('Archive is too large to open safely')
  })

  it('opens a standalone gz as one file', async () => {
    const gz = await compress(new TextEncoder().encode('log line'), 'gzip')
    const result = await readArchive(toFile(gz, 'app.log.gz'))
    expect(result.files.map((f) => f.path)).toEqual(['app.log'])
    expect(await result.files[0]!.file.text()).toBe('log line')
  })

  it('standalone gz obeys the size limit', async () => {
    const gz = await compress(new Uint8Array(5 * 1024 * 1024), 'gzip')
    await expect(readArchive(toFile(gz, 'big.bin.gz'), { ...DEFAULT_LIMITS, maxFileBytes: 1024 * 1024 }))
      .rejects.toThrow('Archive is too large to open safely')
  })

  it('reads a deb package', async () => {
    const control = await compress(makeTar([{ name: './control', data: 'Package: x\n' }]), 'gzip')
    const deb = makeAr([
      { name: 'debian-binary', data: new TextEncoder().encode('2.0\n') },
      { name: 'control.tar.gz', data: control },
      { name: 'data.tar', data: makeTar([{ name: './usr/bin/tool', data: '#!/bin/sh\n' }]) },
    ])
    const result = await readArchive(toFile(deb, 'pkg.deb'))
    expect(result.files.map((f) => f.path).sort()).toEqual(['control/control', 'data/usr/bin/tool', 'debian-binary'])
    expect(result.skipped).toEqual([])
  })

  it('skips deb members with unsupported compression', async () => {
    const control = await compress(makeTar([{ name: './control', data: 'Package: x\n' }]), 'gzip')
    const deb = makeAr([
      { name: 'debian-binary', data: new TextEncoder().encode('2.0\n') },
      { name: 'control.tar.gz', data: control },
      { name: 'data.tar.lzma', data: new TextEncoder().encode('not lzma') },
    ])
    const result = await readArchive(toFile(deb, 'pkg.deb'))
    expect(result.files.map((f) => f.path).sort()).toEqual(['control/control', 'debian-binary'])
    expect(result.skipped).toEqual([{ path: 'data.tar.lzma', reason: 'unsupported compression (lzma)' }])
  })

  it('rejects a file that is not a deb', async () => {
    await expect(readArchive(toFile(new TextEncoder().encode('hello'), 'pkg.deb'))).rejects.toThrow('Not a valid DEB package')
  })

  it('opens nested archives in place', async () => {
    const inner = await makeZip([{ name: 'A.class', data: 'abc' }])
    const outer = await makeZip([
      { name: 'README.txt', data: 'hi' },
      { name: 'lib/inner.jar', data: inner },
    ])
    const result = await readArchive(toFile(outer, 'outer.zip'))
    expect(result.files.map((f) => f.path)).toContain('lib/inner.jar/A.class')
    expect(result.files.map((f) => f.path)).not.toContain('lib/inner.jar')
  })

  it('stops nesting at maxDepth', async () => {
    const innermost = await makeZip([{ name: 'leaf.txt', data: 'leaf' }])
    const middle = await makeZip([{ name: 'mid.jar', data: innermost }])
    const outer = await makeZip([
      { name: 'README.txt', data: 'hi' },
      { name: 'outer.jar', data: middle },
    ])
    const result = await readArchive(toFile(outer, 'outer.zip'), DEFAULT_LIMITS, { maxDepth: 2 })
    expect(result.files.map((f) => f.path)).toContain('outer.jar/mid.jar')
    expect(result.files.map((f) => f.path)).not.toContain('outer.jar/mid.jar/leaf.txt')
  })

  it('keeps an unreadable nested archive as a file', async () => {
    const outer = await makeZip([
      { name: 'broken.zip', data: 'garbage' },
      { name: 'good.txt', data: 'ok' },
    ])
    const result = await readArchive(toFile(outer, 'outer.zip'))
    expect(result.files.map((f) => f.path)).toContain('broken.zip')
    expect(result.skipped).toEqual([{ path: 'broken.zip', reason: 'could not open nested archive: Not a valid ZIP file' }])
  })

  it('nested archives share one budget', async () => {
    const inner = async () => makeZip([{ name: 'big.bin', data: 'x'.repeat(600 * 1024), method: 8 }])
    const outer = await makeZip([
      { name: 'a.zip', data: await inner() },
      { name: 'b.zip', data: await inner() },
    ])
    await expect(readArchive(toFile(outer, 'outer.zip'), { ...DEFAULT_LIMITS, maxTotalBytes: 1024 * 1024 }))
      .rejects.toThrow('Archive is too large to open safely')
  })

  it('nesting can be turned off', async () => {
    const inner = await makeZip([{ name: 'A.class', data: 'abc' }])
    const outer = await makeZip([
      { name: 'README.txt', data: 'hi' },
      { name: 'lib/inner.jar', data: inner },
    ])
    const result = await readArchive(toFile(outer, 'outer.zip'), DEFAULT_LIMITS, { nested: false })
    expect(result.files.map((f) => f.path)).toContain('lib/inner.jar')
    expect(result.files.map((f) => f.path)).not.toContain('lib/inner.jar/A.class')
  })
})

describe('limit presets', () => {
  it('ArchiveError derives a code from the limit messages', () => {
    expect(new ArchiveError('Archive is too large to open safely').code).toBe('too-large')
    expect(new ArchiveError('Archive has too many entries').code).toBe('too-many-entries')
    expect(new ArchiveError('Not a valid ZIP file').code).toBe('other')
    expect(new ArchiveError('Not a valid ZIP file', 'too-large').code).toBe('too-large')
    expect(new ArchiveError('Archive is too large to open safely', 'other').code).toBe('other')
  })

  it('readArchive limit errors carry their code', async () => {
    const zip = await makeZip([
      { name: 'a.txt', data: '1' },
      { name: 'b.txt', data: '2' },
    ])
    try {
      await readArchive(toFile(zip, 'test.zip'), { ...DEFAULT_LIMITS, maxEntries: 1 })
      expect.unreachable()
    } catch (err) {
      expect(err).toBeInstanceOf(ArchiveError)
      expect((err as ArchiveError).code).toBe('too-many-entries')
    }
    const bigZip = await makeZip([{ name: 'a.txt', data: 'x'.repeat(2000) }])
    try {
      await readArchive(toFile(bigZip, 'big.zip'), { ...DEFAULT_LIMITS, maxTotalBytes: 1000 })
      expect.unreachable()
    } catch (err) {
      expect(err).toBeInstanceOf(ArchiveError)
      expect((err as ArchiveError).code).toBe('too-large')
    }
  })

  it('limit presets grow monotonically', () => {
    for (const key of ['maxEntries', 'maxTotalBytes', 'maxFileBytes'] as const) {
      expect(LIMIT_PRESETS.large.limits[key]).toBeGreaterThan(LIMIT_PRESETS.standard.limits[key])
      expect(LIMIT_PRESETS.max.limits[key]).toBeGreaterThan(LIMIT_PRESETS.large.limits[key])
    }
    expect(LIMIT_PRESETS.max.limits.maxTotalBytes).toBeLessThan(2 ** 31)
    expect(PRESET_ORDER).toEqual(['standard', 'large', 'max'])
  })

  it('largerPresets lists only bigger presets', () => {
    expect(largerPresets('standard')).toEqual(['large', 'max'])
    expect(largerPresets('large')).toEqual(['max'])
    expect(largerPresets('max')).toEqual([])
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
    expect(isArchiveName('a.gz')).toBe(true)
    expect(isArchiveName('a.tar.xz')).toBe(true)
    expect(isArchiveName('a.txz')).toBe(true)
    expect(isArchiveName('a.tar.zst')).toBe(true)
    expect(isArchiveName('a.tbz2')).toBe(true)
    expect(isArchiveName('a.xz')).toBe(true)
    expect(isArchiveName('a.zst')).toBe(true)
    expect(isArchiveName('a.bz2')).toBe(true)
    expect(isArchiveName('a.7z')).toBe(true)
    expect(isArchiveName('a.rar')).toBe(true)
    expect(isArchiveName('a.zipx')).toBe(false)
    expect(isArchiveName('archive')).toBe(false)
  })
})

describe('review fixes (part 2)', () => {
  it('keeps WEB-INF and META-INF as top folders', async () => {
    const war = await makeZip([{ name: 'WEB-INF/web.xml', data: '<web-app/>' }, { name: 'WEB-INF/lib/a.txt', data: 'a' }])
    const result = await readArchive(toFile(war, 'app.war'))
    expect(result.root).toBeUndefined()
    expect(result.files.map((f) => f.path).sort()).toEqual(['WEB-INF/lib/a.txt', 'WEB-INF/web.xml'])
  })

  it('allows archives with more than 20,000 entries by default', () => {
    expect(DEFAULT_LIMITS.maxEntries).toBeGreaterThanOrEqual(100000)
  })
})

// Node's fs is loaded dynamically so the browser tsconfig needs no Node type definitions.
const nodeFs = import('node:fs' as string) as Promise<{ readFileSync(path: URL): Uint8Array }>
const fixture = async (name: string) =>
  new File([(await nodeFs).readFileSync(new URL(`./__fixtures__/${name}`, import.meta.url)) as BlobPart], name)

describe('archives part 3: xz, zstd, bzip2, 7z, RAR', () => {

  beforeAll(async () => {
    setLibarchiveOpener(async (file) => {
      const mod = (await import('libarchive.js/dist/libarchive-node.mjs' as string)) as {
        Archive: { open(f: File): Promise<unknown> }
      }
      return (await mod.Archive.open(file)) as LibarchiveReader
    })
  })

  it('reads tar.xz, tar.zst and tar.bz2', async () => {
    for (const name of ['tree.tar.xz', 'tree.tar.zst', 'tree.tar.bz2']) {
      const result = await readArchive(await fixture(name))
      expect(result.root).toBe('pkg-1.0')
      expect(result.files.map((f) => f.path).sort()).toEqual(['README.txt', 'src/main.c', 'src/日本.txt'])
      expect(await result.files.find((f) => f.path === 'src/日本.txt')!.file.text()).toBe('unicode\n')
    }
  })

  it('opens standalone xz, zst and bz2 files', async () => {
    for (const name of ['note.txt.xz', 'note.txt.zst', 'note.txt.bz2']) {
      const result = await readArchive(await fixture(name))
      expect(result.files.map((f) => f.path)).toEqual(['note.txt'])
      expect(await result.files[0]!.file.text()).toBe('note line\n')
    }
  })

  it('stops xz, zstd and bzip2 bombs at the size limit', async () => {
    for (const name of ['zeros-50mb.xz', 'zeros-50mb.zst', 'zeros-50mb.bz2']) {
      // Stopped at 1 MB either way; whether it is reported as too large or as a bomb depends on the ratio.
      await expect(readArchive(await fixture(name), { ...DEFAULT_LIMITS, maxFileBytes: 1024 * 1024 }))
        .rejects.toBeInstanceOf(ArchiveError)
    }
  })

  it('reads deb packages compressed with xz and zstd', async () => {
    for (const name of ['tool-xz.deb', 'tool-zst.deb']) {
      const result = await readArchive(await fixture(name))
      expect(result.files.map((f) => f.path).sort()).toEqual(['control/control', 'data/usr/bin/tool', 'debian-binary'])
    }
  })

  it('reads 7z archives', async () => {
    const result = await readArchive(await fixture('tree.7z'), DEFAULT_LIMITS, {})
    expect(result.root).toBe('pkg-1.0')
    const paths = result.files.map((f) => f.path)
    expect(paths).toContain('README.txt')
    expect(paths).toContain('src/main.c')
    expect(paths).toContain('src/日本.txt')
    expect(await result.files.find((f) => f.path === 'README.txt')!.file.text()).toBe('hello\n')
    expect(await result.files.find((f) => f.path === 'src/main.c')!.file.text()).toBe('int main(){return 0;}\n')
  }, 30000)

  it('reads RAR 5 and RAR 4 archives', async () => {
    for (const name of ['tree.rar', 'tree-rar4.rar']) {
      const result = await readArchive(await fixture(name))
      const paths = result.files.map((f) => f.path)
      expect(paths).toContain('README.txt')
      expect(paths).toContain('src/main.c')
      expect(await result.files.find((f) => f.path === 'README.txt')!.file.text()).toBe('hello\n')
      expect(await result.files.find((f) => f.path === 'src/main.c')!.file.text()).toBe('int main(){return 0;}\n')
      // Known libarchive.js limitation: its RAR reader cannot convert non-Latin names in WebAssembly
      // (no iconv), so 'src/日本.txt' arrives with a placeholder name. The file and contents still arrive.
      const other = result.files.find((f) => f.path.startsWith('src/') && f.path !== 'src/main.c')
      expect(other && (await other.file.text())).toBe('unicode\n')
    }
  }, 30000)

  it('rejects encrypted 7z archives', async () => {
    await expect(readArchive(await fixture('encrypted.7z'))).rejects.toThrow('Encrypted archives are not supported')
  }, 30000)

  it('stops a 7z bomb before extracting', async () => {
    await expect(readArchive(await fixture('zeros-50mb.7z'), { ...DEFAULT_LIMITS, maxTotalBytes: 1024 * 1024 }))
      .rejects.toThrow('Archive is too large to open safely')
  }, 30000)

  it('repairName fixes UTF-8 names decoded as Latin-1', () => {
    expect(repairName('pkg/æ\u0097¥æ\u009c¬.txt')).toBe('pkg/日本.txt')
    expect(repairName('plain.txt')).toBe('plain.txt')
    expect(repairName('café')).toBe('café')
  })
})

describe('libarchive pre-checks (review)', () => {
  const fake = (sizes: number[]) => {
    const calls = { extract: 0, close: 0 }
    const reader: LibarchiveReader = {
      hasEncryptedData: async () => false,
      getFilesArray: async () => sizes.map((size, i) => ({ path: 'd/', file: { name: `f${i}.bin`, size } })),
      extractFiles: async () => { calls.extract++ },
      close: async () => { calls.close++ },
    }
    return { reader, calls }
  }
  afterAll(() => setLibarchiveOpener(realOpener!))
  let realOpener: LibarchiveOpener | undefined

  it('refuses a 7z whose declared sizes exceed the budget before extracting', async () => {
    const { reader, calls } = fake([600 * 1024, 600 * 1024])
    realOpener ??= currentOpener()
    setLibarchiveOpener(async () => reader)
    await expect(readArchive(new File(['x'], 'big.7z'), { ...DEFAULT_LIMITS, maxTotalBytes: 1024 * 1024 }))
      .rejects.toThrow('Archive is too large to open safely')
    expect(calls.extract).toBe(0)
    expect(calls.close).toBe(1)
  })

  it('refuses a 7z with one file over the per-file limit before extracting', async () => {
    const { reader, calls } = fake([10, 5 * 1024 * 1024])
    realOpener ??= currentOpener()
    setLibarchiveOpener(async () => reader)
    await expect(readArchive(new File(['x'], 'one-big.7z'), { ...DEFAULT_LIMITS, maxFileBytes: 1024 * 1024 }))
      .rejects.toThrow('Archive is too large to open safely')
    expect(calls.extract).toBe(0)
  })

  it('refuses a 7z whose declared sizes are bomb-like before extracting', async () => {
    const { reader, calls } = fake([300 * 1024 * 1024])
    realOpener ??= currentOpener()
    setLibarchiveOpener(async () => reader)
    const big = { maxEntries: 10, maxTotalBytes: 2_000_000_000, maxFileBytes: 1_000_000_000 }
    await expect(readArchive(new File(['x'], 'tiny.7z'), big)).rejects.toThrow('decompression bomb')
    expect(calls.extract).toBe(0)
  })
})

describe('decompression bomb checks', () => {
  /** Two central-directory entries sharing one compressed stream: the trick behind non-recursive zip bombs. */
  function overlappingZip(): Uint8Array {
    const single = rawZip('a.txt', 0, new TextEncoder().encode('hello'), 5)
    const cdOffset = 30 + 5 + 5
    const central = single.subarray(cdOffset, cdOffset + 46 + 5)
    const second = central.slice()
    second[46] = 'b'.charCodeAt(0) // same local header offset (0), different name
    const eocd = new DataView(new ArrayBuffer(22))
    eocd.setUint32(0, 0x06054b50, true); eocd.setUint16(8, 2, true); eocd.setUint16(10, 2, true)
    eocd.setUint32(12, central.byteLength * 2, true); eocd.setUint32(16, cdOffset, true)
    return concat(single.subarray(0, cdOffset), central, second, new Uint8Array(eocd.buffer))
  }

  const codeOf = async (p: Promise<unknown>) => {
    try { await p } catch (err) { return err instanceof ArchiveError ? err.code : 'not ArchiveError' }
    return 'resolved'
  }

  it('refuses ZIP entries that overlap as a bomb', async () => {
    expect(await codeOf(readArchive(toFile(overlappingZip(), 'overlap.zip')))).toBe('bomb')
  })

  it('reads a normal two-entry ZIP (no false overlap)', async () => {
    const zip = await makeZip([{ name: 'a.txt', data: 'a' }, { name: 'b.txt', data: 'b' }])
    expect((await readArchive(toFile(zip, 'ok.zip'))).files).toHaveLength(2)
  })

  it('flags xz, zstd, bzip2 and gzip streams that expand past the ratio', async () => {
    const limits = { ...DEFAULT_LIMITS, bombMinBytes: 1024 * 1024 }
    for (const name of ['zeros-50mb.xz', 'zeros-50mb.zst', 'zeros-50mb.bz2']) {
      expect(await codeOf(readArchive(await fixture(name), limits)), name).toBe('bomb')
    }
  })

  it('reports a bomb, not a size problem, when the limit is hit at a bomb ratio', async () => {
    // 16 MB out of at most 7.4 KB in (over 2000:1) when the limit is hit: a bigger limit would not help.
    for (const name of ['zeros-50mb.xz', 'zeros-50mb.zst', 'zeros-50mb.bz2']) {
      expect(await codeOf(readArchive(await fixture(name), { ...DEFAULT_LIMITS, maxFileBytes: 16 * 1024 * 1024 })), name).toBe('bomb')
    }
    // xz: 2 MB from 7.4 KB is under 300:1, plausible for real data, so it stays a size problem.
    expect(await codeOf(readArchive(await fixture('zeros-50mb.xz'), { ...DEFAULT_LIMITS, maxFileBytes: 2 * 1024 * 1024 }))).toBe('too-large')
  })

  it('flags 7z archives whose declared sizes are bomb-like before extracting', async () => {
    expect(await codeOf(readArchive(await fixture('zeros-50mb.7z'), { ...DEFAULT_LIMITS, bombMinBytes: 1024 * 1024 }))).toBe('bomb')
  })

  it('accepts ordinary archives and big-but-plausible ratios', async () => {
    expect((await readArchive(await fixture('tree.tar.xz'))).files).toHaveLength(3)
    expect(() => checkRatio(1024 * 1024, BOMB_MIN_BYTES * 2, DEFAULT_LIMITS)).not.toThrow() // 200:1
    expect(() => checkRatio(1024, BOMB_MIN_BYTES - 1, DEFAULT_LIMITS)).not.toThrow()          // below the minimum
    expect(() => checkRatio(1024, BOMB_MIN_BYTES + 1, DEFAULT_LIMITS)).toThrow(ArchiveError)
  })
})

