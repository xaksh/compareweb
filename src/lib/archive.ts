import type { RelFile } from './files'

export const ARCHIVE_EXTENSIONS = ['.zip', '.jar', '.war', '.ear', '.tar', '.tar.gz', '.tgz']

export function isArchiveName(name: string): boolean {
  const lower = name.toLowerCase()
  return ARCHIVE_EXTENSIONS.some((ext) => lower.endsWith(ext))
}

export interface ArchiveLimits { maxEntries: number; maxTotalBytes: number; maxFileBytes: number }

export const DEFAULT_LIMITS: ArchiveLimits = { maxEntries: 20000, maxTotalBytes: 512 * 1024 * 1024, maxFileBytes: 64 * 1024 * 1024 }

export interface ArchiveResult {
  files: RelFile[]
  skipped: { path: string; reason: string }[]
  /** Top-level folder shared by every entry, stripped from the paths (e.g. "release-1.2"). */
  root?: string
}

export class ArchiveError extends Error {}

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
export function stripCommonRoot(result: ArchiveResult): ArchiveResult {
  const first = result.files[0]?.path.split('/')[0]
  if (!first || !result.files.every((f) => f.path.startsWith(`${first}/`))) return result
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

function toFile(bytes: Uint8Array, path: string): RelFile {
  const basename = path.split('/').pop() ?? path
  return { file: new File([bytes as BlobPart], basename), path }
}

async function decompress(data: Uint8Array, format: 'deflate-raw' | 'gzip', limit: number): Promise<Uint8Array> {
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
        if (total > limit) throw new ArchiveError('Archive is too large to open safely')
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

async function readZip(bytes: Uint8Array, limits: ArchiveLimits): Promise<ArchiveResult> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const searchStart = Math.max(0, bytes.length - 65557)
  let eocd = -1
  for (let i = bytes.length - 22; i >= searchStart; i--) {
    if (i + 22 > bytes.length) continue
    if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break }
  }
  if (eocd < 0) throw new ArchiveError('Not a valid ZIP file')
  const totalEntries = view.getUint16(eocd + 10, true)
  const cdSize = view.getUint32(eocd + 12, true)
  const cdOffset = view.getUint32(eocd + 16, true)
  if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new ArchiveError('ZIP64 archives are not supported yet')
  }
  if (totalEntries > limits.maxEntries) throw new ArchiveError('Archive has too many entries')
  const decoder = new TextDecoder('utf-8')
  const out: ArchiveResult = { files: [], skipped: [] }
  const { skipped } = out
  const seen = new Set<string>()
  let runningTotal = 0
  let offset = cdOffset
  for (let n = 0; n < totalEntries; n++) {
    if (offset + 46 > bytes.length || view.getUint32(offset, true) !== 0x02014b50) {
      throw new ArchiveError('Archive is corrupted or unsupported')
    }
    const flags = view.getUint16(offset + 8, true)
    const method = view.getUint16(offset + 10, true)
    const compressedSize = view.getUint32(offset + 20, true)
    const uncompressedSize = view.getUint32(offset + 24, true)
    const nameLen = view.getUint16(offset + 28, true)
    const extraLen = view.getUint16(offset + 30, true)
    const commentLen = view.getUint16(offset + 32, true)
    const localOffset = view.getUint32(offset + 42, true)
    const name = decoder.decode(bytes.subarray(offset + 46, offset + 46 + nameLen))
    offset += 46 + nameLen + extraLen + commentLen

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
      if (runningTotal + compressedSize > limits.maxTotalBytes) {
        throw new ArchiveError('Archive is too large to open safely')
      }
      data = compressed.slice()
    } else {
      const limit = Math.min(limits.maxFileBytes, limits.maxTotalBytes - runningTotal)
      if (limit < 0) throw new ArchiveError('Archive is too large to open safely')
      data = await decompress(compressed, 'deflate-raw', limit)
    }
    runningTotal += data.byteLength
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

async function readTar(bytes: Uint8Array, limits: ArchiveLimits): Promise<ArchiveResult> {
  if (bytes.length < 512) throw new ArchiveError('Not a valid TAR file')
  const decoder = new TextDecoder('utf-8')
  const out: ArchiveResult = { files: [], skipped: [] }
  const { skipped } = out
  const seen = new Set<string>()
  let runningTotal = 0
  let pendingName: string | null = null
  let offset = 0
  let entryCount = 0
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
    entryCount++
    if (entryCount > limits.maxEntries) throw new ArchiveError('Archive has too many entries')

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
    if (runningTotal + size > limits.maxTotalBytes) {
      throw new ArchiveError('Archive is too large to open safely')
    }
    runningTotal += size
    addFile(out, seen, bytes.slice(dataStart, dataEnd), safe)
    offset = nextOffset
  }
  return out
}

export async function readArchive(file: File, limits: ArchiveLimits = DEFAULT_LIMITS): Promise<ArchiveResult> {
  if (!isArchiveName(file.name)) throw new ArchiveError('Unsupported archive type')
  // The whole archive is read into memory, so refuse files that could never fit the limit.
  if (file.size > limits.maxTotalBytes) throw new ArchiveError('Archive is too large to open safely')
  return stripCommonRoot(await readArchiveBytes(file, limits))
}

async function readArchiveBytes(file: File, limits: ArchiveLimits): Promise<ArchiveResult> {
  const lower = file.name.toLowerCase()
  if (lower.endsWith('.tar.gz') || lower.endsWith('.tgz')) {
    const compressed = new Uint8Array(await file.arrayBuffer())
    const decompressed = await decompress(compressed, 'gzip', limits.maxTotalBytes)
    return readTar(decompressed, limits)
  }
  if (lower.endsWith('.tar')) {
    return readTar(new Uint8Array(await file.arrayBuffer()), limits)
  }
  if (['.zip', '.jar', '.war', '.ear'].some((ext) => lower.endsWith(ext))) {
    return readZip(new Uint8Array(await file.arrayBuffer()), limits)
  }
  throw new ArchiveError('Unsupported archive type')
}
