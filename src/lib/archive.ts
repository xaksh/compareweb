import type { RelFile } from './files'
import { LimitExceeded, decompressBz2, decompressXz, decompressZstd } from './decoders'
import { openWithLibarchive, repairName, type LibarchiveReader } from './libarchive'

export const ARCHIVE_EXTENSIONS = ['.zip', '.jar', '.war', '.ear', '.tar', '.tar.gz', '.tgz', '.gz', '.deb', '.tar.xz', '.txz', '.tar.zst', '.tzst', '.tar.bz2', '.tbz2', '.tbz', '.xz', '.zst', '.bz2', '.7z', '.rar']

export interface ReadOptions { nested?: boolean; maxDepth?: number }

export function isArchiveName(name: string): boolean {
  const lower = name.toLowerCase()
  return ARCHIVE_EXTENSIONS.some((ext) => lower.endsWith(ext))
}

export interface ArchiveLimits {
  maxEntries: number
  maxTotalBytes: number
  maxFileBytes: number
  /** Decompression-bomb detection: output/input ratio above this, once output passes bombMinBytes. */
  bombRatio?: number
  bombMinBytes?: number
}

/** Real files rarely compress past ~100:1; deflate itself tops out near 1032:1. */
export const BOMB_RATIO = 1000
export const BOMB_MIN_BYTES = 100 * 1024 * 1024
const BOMB_MESSAGE = 'Archive looks like a decompression bomb'

export const DEFAULT_LIMITS: ArchiveLimits = { maxEntries: 100000, maxTotalBytes: 512 * 1024 * 1024, maxFileBytes: 64 * 1024 * 1024 }

export type LimitPreset = 'standard' | 'large' | 'max'

export const LIMIT_PRESETS: Record<LimitPreset, { label: string; limits: ArchiveLimits }> = {
  standard: { label: 'Standard (512 MB)', limits: DEFAULT_LIMITS },
  large: { label: 'Large (1 GB)', limits: { maxEntries: 250_000, maxTotalBytes: 1024 * 1024 * 1024, maxFileBytes: 256 * 1024 * 1024 } },
  max: { label: 'Maximum (2 GB)', limits: { maxEntries: 500_000, maxTotalBytes: 2_000_000_000, maxFileBytes: 1024 * 1024 * 1024 } },
}

export const PRESET_ORDER: LimitPreset[] = ['standard', 'large', 'max']

export function largerPresets(current: LimitPreset): LimitPreset[] {
  return PRESET_ORDER.slice(PRESET_ORDER.indexOf(current) + 1)
}

export interface ArchiveResult {
  files: RelFile[]
  skipped: { path: string; reason: string }[]
  /** Top-level folder shared by every entry, stripped from the paths (e.g. "release-1.2"). */
  root?: string
}

export type ArchiveErrorCode = 'too-large' | 'too-many-entries' | 'bomb' | 'other'

export class ArchiveError extends Error {
  readonly code: ArchiveErrorCode

  constructor(message: string, code?: ArchiveErrorCode) {
    super(message)
    this.name = 'ArchiveError'
    this.code = code ?? (message === 'Archive is too large to open safely' ? 'too-large'
      : message === 'Archive has too many entries' ? 'too-many-entries'
        : message === BOMB_MESSAGE ? 'bomb' : 'other')
  }
}

/** Running totals shared by one readArchive call, across the outer and every nested archive. */
interface Budget { entries: number; bytes: number }

function readSafeU64(view: DataView, offset: number): number {
  const value = view.getBigUint64(offset, true)
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new ArchiveError('Archive is too large to open safely')
  return Number(value)
}

/** Bytes still allowed in this readArchive call (the cap for any one decompression). */
function remaining(limits: ArchiveLimits, budget: Budget): number {
  const left = limits.maxTotalBytes - budget.bytes
  if (left < 0) throw new ArchiveError('Archive is too large to open safely')
  return left
}

/** Throws the 'bomb' ArchiveError when `output` bytes came from `input` bytes at an implausible ratio. */
export function checkRatio(input: number, output: number, limits: ArchiveLimits): void {
  const minBytes = limits.bombMinBytes ?? BOMB_MIN_BYTES
  const ratio = limits.bombRatio ?? BOMB_RATIO
  if (output > minBytes && output > Math.max(input, 1) * ratio) throw new ArchiveError(BOMB_MESSAGE)
}

const ratioGuard = (input: number, limits: ArchiveLimits) => (output: number) => checkRatio(input, output, limits)

/**
 * The error for a stream that hit its size limit. If it got there at a bomb-like ratio, say so: offering a
 * bigger limit for a bomb would only let it grow further.
 */
function limitError(input: number, limit: number, limits: ArchiveLimits): ArchiveError {
  if (limit >= 1024 * 1024 && limit > Math.max(input, 1) * (limits.bombRatio ?? BOMB_RATIO)) return new ArchiveError(BOMB_MESSAGE)
  return new ArchiveError('Archive is too large to open safely')
}

function budgetEntry(budget: Budget, limits: ArchiveLimits): void {
  budget.entries++
  if (budget.entries > limits.maxEntries) throw new ArchiveError('Archive has too many entries')
}

export function safeArchivePath(raw: string): string | null {
  if (raw.includes('\0')) return null
  const converted = raw.replace(/\\/g, '/')
  if (converted.endsWith('/')) return null
  if (converted.startsWith('/')) return null
  if (/^[A-Za-z]:/.test(converted)) return null
  const segments = converted.split('/')
  if (segments.some((seg) => seg === '..')) return null
  const cleaned = segments.filter((seg) => seg !== '' && seg !== '.')
  if (cleaned.length === 0) return null
  return cleaned.join('/')
}

/**
 * Release archives usually wrap everything in one versioned folder ("app-1.1/…" vs "app-1.2/…").
 * Strip it when every file shares it, so two releases line up path by path, the same way a
 * picked or dropped folder is treated as the root. Skipped entries keep their raw archive path.
 */
/** Top folders that are part of a format's layout (Java archives), never a version wrapper. */
const KEEP_TOP_FOLDERS = new Set(['META-INF', 'WEB-INF'])

export function stripCommonRoot(result: ArchiveResult): ArchiveResult {
  const first = result.files[0]?.path.split('/')[0]
  if (!first || KEEP_TOP_FOLDERS.has(first.toUpperCase())) return result
  if (!result.files.every((f) => f.path.startsWith(`${first}/`))) return result
  const cut = first.length + 1
  return {
    ...result,
    files: result.files.map((f) => ({ ...f, path: f.path.slice(cut) })),
    root: first,
  }
}

/** Adds a file unless an earlier entry already used the same path (later duplicates are skipped). */
function addFile(out: ArchiveResult, seen: Set<string>, bytes: Uint8Array, path: string): void {
  if (seen.has(path)) {
    out.skipped.push({ path, reason: 'duplicate path' })
    return
  }
  seen.add(path)
  out.files.push(toFile(bytes, path))
}

/** Like addFile, for an already extracted File (no copy). */
function addRelFile(out: ArchiveResult, seen: Set<string>, file: File, path: string): void {
  if (seen.has(path)) {
    out.skipped.push({ path, reason: 'duplicate path' })
    return
  }
  seen.add(path)
  out.files.push({ file, path })
}

function toFile(bytes: Uint8Array, path: string): RelFile {
  const basename = path.split('/').pop() ?? path
  return { file: new File([bytes as BlobPart], basename), path }
}

async function decompress(data: Uint8Array, format: 'deflate-raw' | 'gzip', limit: number, limits: ArchiveLimits): Promise<Uint8Array> {
  const guard = ratioGuard(data.byteLength, limits)
  try {
    const stream = new Blob([data as BlobPart]).stream().pipeThrough(new DecompressionStream(format))
    const reader = stream.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (value) {
        total += value.byteLength
        if (total > limit) throw limitError(data.byteLength, limit, limits)
        guard(total)
        chunks.push(value)
      }
    }
    const out = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
      out.set(chunk, offset)
      offset += chunk.byteLength
    }
    return out
  } catch (err) {
    if (err instanceof ArchiveError) throw err
    throw new ArchiveError('Archive is corrupted or unsupported')
  }
}

async function decode(kind: 'gzip' | 'xz' | 'zstd' | 'bz2', data: Uint8Array, limit: number, limits: ArchiveLimits): Promise<Uint8Array> {
  const guard = ratioGuard(data.byteLength, limits)
  try {
    if (kind === 'gzip') return await decompress(data, 'gzip', limit, limits)
    if (kind === 'xz') return await decompressXz(data, limit, guard)
    if (kind === 'zstd') return await decompressZstd(data, limit, guard)
    return await decompressBz2(data, limit, guard)
  } catch (err) {
    if (err instanceof ArchiveError) throw err
    if (err instanceof LimitExceeded) throw limitError(data.byteLength, limit, limits)
    throw new ArchiveError('Archive is corrupted or unsupported')
  }
}

async function readLibarchive(file: File, limits: ArchiveLimits, budget: Budget): Promise<ArchiveResult> {
  let reader: LibarchiveReader
  try {
    reader = await openWithLibarchive(file)
  } catch (err) {
    if (err instanceof ArchiveError) throw err
    throw new ArchiveError('Archive is corrupted or unsupported')
  }
  try {
    if ((await reader.hasEncryptedData()) === true) throw new ArchiveError('Encrypted archives are not supported')
    const listed = await reader.getFilesArray()
    for (let i = 0; i < listed.length; i++) budgetEntry(budget, limits)
    // libarchive extracts everything in one pass, so files over maxFileBytes would still be decompressed:
    // count every declared size, and refuse before extracting anything.
    let listedTotal = 0
    for (const entry of listed) {
      if (entry.file.size > limits.maxFileBytes) throw new ArchiveError('Archive is too large to open safely')
      listedTotal += entry.file.size
    }
    if (budget.bytes + listedTotal > limits.maxTotalBytes) throw new ArchiveError('Archive is too large to open safely')
    checkRatio(file.size, listedTotal, limits)
    await reader.extractFiles()
    const extracted = await reader.getFilesArray()
    const out: ArchiveResult = { files: [], skipped: [] }
    const seen = new Set<string>()
    for (const entry of extracted) {
      const raw = repairName(entry.path + entry.file.name)
      const safe = safeArchivePath(raw)
      if (safe === null) {
        out.skipped.push({ path: raw, reason: 'unsafe path' })
        continue
      }
      if (!(entry.file instanceof File)) {
        out.skipped.push({ path: safe, reason: 'could not extract' })
        continue
      }
      if (entry.file.size > limits.maxFileBytes) {
        out.skipped.push({ path: safe, reason: 'too large' })
        continue
      }
      if (budget.bytes + entry.file.size > limits.maxTotalBytes) throw new ArchiveError('Archive is too large to open safely')
      budget.bytes += entry.file.size
      addRelFile(out, seen, entry.file, safe)
    }
    return out
  } catch (err) {
    if (err instanceof ArchiveError) throw err
    throw new ArchiveError('Archive is corrupted or unsupported')
  } finally {
    await reader.close().catch(() => undefined) // the worker may already be gone after extractFiles()
  }
}

async function readZip(bytes: Uint8Array, limits: ArchiveLimits, budget: Budget): Promise<ArchiveResult> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const searchStart = Math.max(0, bytes.length - 65557)
  let eocd = -1
  for (let i = bytes.length - 22; i >= searchStart; i--) {
    if (i + 22 > bytes.length) continue
    if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break }
  }
  if (eocd < 0) throw new ArchiveError('Not a valid ZIP file')
  let totalEntries = view.getUint16(eocd + 10, true)
  let cdSize = view.getUint32(eocd + 12, true)
  let cdOffset = view.getUint32(eocd + 16, true)
  if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    if (eocd < 20 || view.getUint32(eocd - 20, true) !== 0x07064b50) {
      throw new ArchiveError('Archive is corrupted or unsupported')
    }
    const zip64Offset = readSafeU64(view, eocd - 20 + 8)
    if (zip64Offset + 56 > bytes.length || view.getUint32(zip64Offset, true) !== 0x06064b50) {
      throw new ArchiveError('Archive is corrupted or unsupported')
    }
    totalEntries = readSafeU64(view, zip64Offset + 32)
    cdSize = readSafeU64(view, zip64Offset + 40)
    cdOffset = readSafeU64(view, zip64Offset + 48)
  }
  if (budget.entries + totalEntries > limits.maxEntries) throw new ArchiveError('Archive has too many entries')
  budget.entries += totalEntries
  const decoder = new TextDecoder('utf-8')
  const out: ArchiveResult = { files: [], skipped: [] }
  const { skipped } = out
  const seen = new Set<string>()
  // Pass 1: parse the whole central directory, so entry data ranges can be checked before anything is
  // decompressed. Pass 2 below extracts.
  const entries: { name: string; flags: number; method: number; compressedSize: number; uncompressedSize: number; localOffset: number }[] = []
  let offset = cdOffset
  for (let n = 0; n < totalEntries; n++) {
    if (offset + 46 > bytes.length || view.getUint32(offset, true) !== 0x02014b50) {
      throw new ArchiveError('Archive is corrupted or unsupported')
    }
    const flags = view.getUint16(offset + 8, true)
    const method = view.getUint16(offset + 10, true)
    let compressedSize = view.getUint32(offset + 20, true)
    let uncompressedSize = view.getUint32(offset + 24, true)
    const nameLen = view.getUint16(offset + 28, true)
    const extraLen = view.getUint16(offset + 30, true)
    const commentLen = view.getUint16(offset + 32, true)
    let localOffset = view.getUint32(offset + 42, true)
    const name = decoder.decode(bytes.subarray(offset + 46, offset + 46 + nameLen))
    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localOffset === 0xffffffff) {
      const extraStart = offset + 46 + nameLen
      const extraEnd = extraStart + extraLen
      let pos = extraStart
      let found = false
      while (pos + 4 <= extraEnd) {
        const id = view.getUint16(pos, true)
        const size = view.getUint16(pos + 2, true)
        const fieldStart = pos + 4
        if (fieldStart + size > extraEnd) break
        if (id === 0x0001) {
          found = true
          let p = fieldStart
          if (uncompressedSize === 0xffffffff) { if (p + 8 > fieldStart + size) throw new ArchiveError('Archive is corrupted or unsupported'); uncompressedSize = readSafeU64(view, p); p += 8 }
          if (compressedSize === 0xffffffff) { if (p + 8 > fieldStart + size) throw new ArchiveError('Archive is corrupted or unsupported'); compressedSize = readSafeU64(view, p); p += 8 }
          if (localOffset === 0xffffffff) { if (p + 8 > fieldStart + size) throw new ArchiveError('Archive is corrupted or unsupported'); localOffset = readSafeU64(view, p); p += 8 }
          break
        }
        pos = fieldStart + size
      }
      if (!found) throw new ArchiveError('Archive is corrupted or unsupported')
    }
    offset += 46 + nameLen + extraLen + commentLen
    entries.push({ name, flags, method, compressedSize, uncompressedSize, localOffset })
  }

  // Overlapping entries (several entries sharing one compressed stream) are how the worst zip bombs reach
  // huge output from a small file. No legitimate archive does this.
  const ranges: [number, number][] = []
  for (const e of entries) {
    if (e.name.endsWith('/') || e.compressedSize === 0) continue
    if (e.localOffset + 30 > bytes.length || view.getUint32(e.localOffset, true) !== 0x04034b50) continue // reported in pass 2
    const start = e.localOffset + 30 + view.getUint16(e.localOffset + 26, true) + view.getUint16(e.localOffset + 28, true)
    ranges.push([e.localOffset, start + e.compressedSize])
  }
  ranges.sort((a, b) => a[0] - b[0])
  for (let i = 1; i < ranges.length; i++) {
    if (ranges[i]![0] < ranges[i - 1]![1]) throw new ArchiveError(BOMB_MESSAGE)
  }

  // Pass 2: extract.
  for (const { name, flags, method, compressedSize, uncompressedSize, localOffset } of entries) {
    if (name.endsWith('/')) continue
    const safe = safeArchivePath(name)
    if (safe === null) {
      skipped.push({ path: name, reason: 'unsafe path' })
      continue
    }
    if (flags & 1) {
      skipped.push({ path: safe, reason: 'encrypted' })
      continue
    }
    if (method !== 0 && method !== 8) {
      skipped.push({ path: safe, reason: `unsupported compression method ${method}` })
      continue
    }
    // Stored entries: the real size is the stored byte count, whatever the header claims.
    if ((method === 0 ? compressedSize : uncompressedSize) > limits.maxFileBytes) {
      skipped.push({ path: safe, reason: 'too large' })
      continue
    }
    if (localOffset + 30 > bytes.length || view.getUint32(localOffset, true) !== 0x04034b50) {
      throw new ArchiveError('Archive is corrupted or unsupported')
    }
    const localNameLen = view.getUint16(localOffset + 26, true)
    const localExtraLen = view.getUint16(localOffset + 28, true)
    const dataStart = localOffset + 30 + localNameLen + localExtraLen
    if (dataStart + compressedSize > bytes.length) {
      throw new ArchiveError('Archive is corrupted or unsupported')
    }
    const compressed = bytes.subarray(dataStart, dataStart + compressedSize)
    let data: Uint8Array
    if (method === 0) {
      if (budget.bytes + compressedSize > limits.maxTotalBytes) {
        throw new ArchiveError('Archive is too large to open safely')
      }
      data = compressed.slice()
    } else {
      const limit = Math.min(limits.maxFileBytes, limits.maxTotalBytes - budget.bytes)
      if (limit < 0) throw new ArchiveError('Archive is too large to open safely')
      data = await decompress(compressed, 'deflate-raw', limit, limits)
    }
    budget.bytes += data.byteLength
    addFile(out, seen, data, safe)
  }
  return out
}

function readTarString(bytes: Uint8Array, start: number, length: number): string {
  let end = start
  while (end < start + length && bytes[end] !== 0) end++
  return new TextDecoder().decode(bytes.subarray(start, end))
}

/** Octal size field. Anything else (e.g. GNU base-256 sizes for files over 8 GB) is rejected. */
function parseOctal(bytes: Uint8Array, start: number, length: number): number {
  const text = new TextDecoder().decode(bytes.subarray(start, start + length)).replace(/[\0 ]+$/, '').replace(/^ +/, '')
  if (text === '') return 0
  if (!/^[0-7]+$/.test(text)) throw new ArchiveError('Archive is corrupted or unsupported')
  return parseInt(text, 8)
}

/** pax extended header: records are "<byte length> <key>=<value>\n"; lengths count bytes, not characters. */
function paxPath(data: Uint8Array): string | null {
  const decoder = new TextDecoder('utf-8')
  let path: string | null = null
  let pos = 0
  while (pos < data.length) {
    let space = pos
    while (space < data.length && data[space] !== 0x20) space++
    const len = Number.parseInt(decoder.decode(data.subarray(pos, space)), 10)
    if (!Number.isFinite(len) || len <= space - pos || pos + len > data.length) break
    const record = decoder.decode(data.subarray(space + 1, pos + len - 1))
    const eq = record.indexOf('=')
    if (eq > 0 && record.slice(0, eq) === 'path') path = record.slice(eq + 1)
    pos += len
  }
  return path
}

function isZeroBlock(bytes: Uint8Array, start: number): boolean {
  for (let i = start; i < start + 512; i++) if (bytes[i] !== 0) return false
  return true
}

async function readTar(bytes: Uint8Array, limits: ArchiveLimits, budget: Budget): Promise<ArchiveResult> {
  if (bytes.length < 512) throw new ArchiveError('Not a valid TAR file')
  const decoder = new TextDecoder('utf-8')
  const out: ArchiveResult = { files: [], skipped: [] }
  const { skipped } = out
  const seen = new Set<string>()
  let pendingName: string | null = null
  let offset = 0
  while (offset + 512 <= bytes.length) {
    if (isZeroBlock(bytes, offset)) break
    const checksumField = bytes.subarray(offset + 148, offset + 156)
    for (const b of checksumField) {
      const isDigit = b >= 0x30 && b <= 0x37
      if (!isDigit && b !== 0x20 && b !== 0x00) throw new ArchiveError('Not a valid TAR file')
    }
    const name = readTarString(bytes, offset, 100)
    // The prefix field exists only in POSIX ustar headers ("ustar\0"); old GNU headers
    // ("ustar  \0") keep other data in those bytes.
    const posix = readTarString(bytes, offset + 257, 6) === 'ustar'
    const prefix = posix ? readTarString(bytes, offset + 345, 155) : ''
    const size = parseOctal(bytes, offset + 124, 12)
    const typeflag = String.fromCharCode(bytes[offset + 156])
    const dataStart = offset + 512
    const dataEnd = dataStart + size
    if (dataEnd > bytes.length) throw new ArchiveError('Archive is corrupted or unsupported')
    const dataBlocks = Math.ceil(size / 512)
    const nextOffset = dataStart + dataBlocks * 512
    budgetEntry(budget, limits)

    if (typeflag === 'L') {
      pendingName = decoder.decode(bytes.subarray(dataStart, dataEnd)).replace(/\0+$/, '')
      offset = nextOffset
      continue
    }
    if (typeflag === 'x') {
      pendingName = paxPath(bytes.subarray(dataStart, dataEnd)) ?? pendingName
      offset = nextOffset
      continue
    }
    if (typeflag === 'g') { // pax global header: no file of its own
      offset = nextOffset
      continue
    }

    const effective = pendingName ?? (prefix ? `${prefix}/${name}` : name)
    pendingName = null
    if (typeflag === '5') {
      offset = nextOffset
      continue
    }
    if (typeflag !== '0' && typeflag !== '\0') {
      skipped.push({ path: effective, reason: 'link or special file' })
      offset = nextOffset
      continue
    }
    const safe = safeArchivePath(effective)
    if (safe === null) {
      skipped.push({ path: effective, reason: 'unsafe path' })
      offset = nextOffset
      continue
    }
    if (size > limits.maxFileBytes) {
      skipped.push({ path: safe, reason: 'too large' })
      offset = nextOffset
      continue
    }
    if (budget.bytes + size > limits.maxTotalBytes) {
      throw new ArchiveError('Archive is too large to open safely')
    }
    budget.bytes += size
    addFile(out, seen, bytes.slice(dataStart, dataEnd), safe)
    offset = nextOffset
  }
  return out
}

async function readDeb(bytes: Uint8Array, limits: ArchiveLimits, budget: Budget): Promise<ArchiveResult> {
  const magic = new TextDecoder().decode(bytes.subarray(0, 8))
  if (bytes.length < 8 || magic !== '!<arch>\n') throw new ArchiveError('Not a valid DEB package')
  const decoder = new TextDecoder('utf-8')
  const out: ArchiveResult = { files: [], skipped: [] }
  const seen = new Set<string>()
  let offset = 8
  while (offset < bytes.length) {
    if (offset + 60 > bytes.length) throw new ArchiveError('Not a valid DEB package')
    const header = bytes.subarray(offset, offset + 60)
    if (header[58] !== 0x60 || header[59] !== 0x0a) throw new ArchiveError('Not a valid DEB package')
    const sizeText = decoder.decode(header.subarray(48, 58)).trim()
    if (!/^\d+$/.test(sizeText)) throw new ArchiveError('Not a valid DEB package')
    const size = Number(sizeText)
    const dataStart = offset + 60
    const dataEnd = dataStart + size
    if (dataEnd > bytes.length) throw new ArchiveError('Not a valid DEB package')
    const data = bytes.slice(dataStart, dataEnd)
    let name = decoder.decode(header.subarray(0, 16)).replace(/ +$/, '')
    if (name.endsWith('/')) name = name.slice(0, -1).replace(/ +$/, '')
    budgetEntry(budget, limits)
    if (name === 'debian-binary') {
      if (budget.bytes + data.byteLength > limits.maxTotalBytes) {
        throw new ArchiveError('Archive is too large to open safely')
      }
      budget.bytes += data.byteLength
      addFile(out, seen, data, 'debian-binary')
    } else if (name === 'control.tar' || name === 'control.tar.gz' || name === 'control.tar.xz' || name === 'control.tar.zst' || name === 'control.tar.bz2' || name === 'data.tar' || name === 'data.tar.gz' || name === 'data.tar.xz' || name === 'data.tar.zst' || name === 'data.tar.bz2') {
      const prefix = name.startsWith('control.') ? 'control' : 'data'
      let tarBytes: Uint8Array = data
      if (name.endsWith('.gz')) tarBytes = await decode('gzip', data, remaining(limits, budget), limits)
      else if (name.endsWith('.xz')) tarBytes = await decode('xz', data, remaining(limits, budget), limits)
      else if (name.endsWith('.zst')) tarBytes = await decode('zstd', data, remaining(limits, budget), limits)
      else if (name.endsWith('.bz2')) tarBytes = await decode('bz2', data, remaining(limits, budget), limits)
      const inner = await readTar(tarBytes, limits, budget)
      for (const f of inner.files) addRelFile(out, seen, f.file, `${prefix}/${f.path}`)
      for (const s of inner.skipped) out.skipped.push({ path: `${prefix}/${s.path}`, reason: s.reason })
    } else if ((name.startsWith('control.') || name.startsWith('data.')) && /\.lzma$/.test(name)) {
      out.skipped.push({ path: name, reason: `unsupported compression (${name.slice(name.lastIndexOf('.') + 1)})` })
    } else {
      out.skipped.push({ path: name, reason: 'unknown package member' })
    }
    offset = dataEnd + (size % 2)
  }
  return out
}

async function expandNested(
  result: ArchiveResult,
  limits: ArchiveLimits,
  budget: Budget,
  options: ReadOptions,
  depth: number,
): Promise<ArchiveResult> {
  const maxDepth = options.maxDepth ?? 3
  if (options.nested === false || depth >= maxDepth) return result
  const files: RelFile[] = []
  const skipped = [...result.skipped]
  const seen = new Set<string>()
  for (const f of result.files) {
    if (!isArchiveName(f.path)) {
      if (!seen.has(f.path)) { seen.add(f.path); files.push(f) }
      continue
    }
    const bytes = new Uint8Array(await f.file.arrayBuffer())
    try {
      const inner = await readArchiveBytes(new File([bytes as BlobPart], f.path.split('/').pop() ?? f.path), limits, budget, options, depth + 1)
      for (const innerFile of inner.files) {
        const path = `${f.path}/${innerFile.path}`
        if (seen.has(path)) { skipped.push({ path, reason: 'duplicate path' }); continue }
        seen.add(path)
        files.push({ file: innerFile.file, path }) // reuse the extracted File, no extra copy
      }
      for (const s of inner.skipped) skipped.push({ path: `${f.path}/${s.path}`, reason: s.reason })
    } catch (err) {
      if (err instanceof ArchiveError && (err.message === 'Archive has too many entries' || err.message === 'Archive is too large to open safely')) throw err
      if (!seen.has(f.path)) { seen.add(f.path); files.push(f) }
      skipped.push({ path: f.path, reason: `could not open nested archive: ${err instanceof Error ? err.message : 'unknown error'}` })
    }
  }
  return { files, skipped }
}

export async function readArchive(file: File, limits: ArchiveLimits = DEFAULT_LIMITS, options: ReadOptions = {}): Promise<ArchiveResult> {
  if (!isArchiveName(file.name)) throw new ArchiveError('Unsupported archive type')
  // The whole archive is read into memory, so refuse files that could never fit the limit.
  if (file.size > limits.maxTotalBytes) throw new ArchiveError('Archive is too large to open safely')
  const budget: Budget = { entries: 0, bytes: 0 }
  const result = await readArchiveBytes(file, limits, budget, options, 1)
  // Whole-archive check: catches bombs built from many entries or nested layers that each look modest.
  checkRatio(file.size, budget.bytes, limits)
  if (file.name.toLowerCase().endsWith('.deb')) return result
  return stripCommonRoot(result)
}

async function readArchiveBytes(file: File, limits: ArchiveLimits, budget: Budget, options: ReadOptions, depth: number): Promise<ArchiveResult> {
  const lower = file.name.toLowerCase()
  if (file.size > limits.maxTotalBytes) throw new ArchiveError('Archive is too large to open safely')
  let result: ArchiveResult
  if (lower.endsWith('.tar.gz') || lower.endsWith('.tgz')) {
    const compressed = new Uint8Array(await file.arrayBuffer())
    const decompressed = await decode('gzip', compressed, remaining(limits, budget), limits)
    result = await readTar(decompressed, limits, budget)
  } else if (lower.endsWith('.tar.xz') || lower.endsWith('.txz')) {
    const compressed = new Uint8Array(await file.arrayBuffer())
    const decompressed = await decode('xz', compressed, remaining(limits, budget), limits)
    result = await readTar(decompressed, limits, budget)
  } else if (lower.endsWith('.tar.zst') || lower.endsWith('.tzst')) {
    const compressed = new Uint8Array(await file.arrayBuffer())
    const decompressed = await decode('zstd', compressed, remaining(limits, budget), limits)
    result = await readTar(decompressed, limits, budget)
  } else if (lower.endsWith('.tar.bz2') || lower.endsWith('.tbz2') || lower.endsWith('.tbz')) {
    const compressed = new Uint8Array(await file.arrayBuffer())
    const decompressed = await decode('bz2', compressed, remaining(limits, budget), limits)
    result = await readTar(decompressed, limits, budget)
  } else if (lower.endsWith('.tar')) {
    result = await readTar(new Uint8Array(await file.arrayBuffer()), limits, budget)
  } else if (['.zip', '.jar', '.war', '.ear'].some((ext) => lower.endsWith(ext))) {
    result = await readZip(new Uint8Array(await file.arrayBuffer()), limits, budget)
  } else if (lower.endsWith('.gz') || lower.endsWith('.xz') || lower.endsWith('.zst') || lower.endsWith('.bz2')) {
    const kind = lower.endsWith('.gz') ? 'gzip' : lower.endsWith('.xz') ? 'xz' : lower.endsWith('.zst') ? 'zstd' : 'bz2'
    const extLen = kind === 'gzip' ? 3 : kind === 'xz' ? 3 : kind === 'zstd' ? 4 : 4
    const limit = Math.min(limits.maxFileBytes, limits.maxTotalBytes - budget.bytes)
    if (limit < 0) throw new ArchiveError('Archive is too large to open safely')
    const decompressed = await decode(kind, new Uint8Array(await file.arrayBuffer()), limit, limits)
    budgetEntry(budget, limits)
    budget.bytes += decompressed.byteLength
    const name = file.name.slice(0, -extLen) || 'file'
    result = { files: [toFile(decompressed, name)], skipped: [] }
  } else if (lower.endsWith('.deb')) {
    result = await readDeb(new Uint8Array(await file.arrayBuffer()), limits, budget)
  } else if (lower.endsWith('.7z') || lower.endsWith('.rar')) {
    result = await readLibarchive(file, limits, budget)
  } else {
    throw new ArchiveError('Unsupported archive type')
  }
  return expandNested(result, limits, budget, options, depth)
}
