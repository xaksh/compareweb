export class LimitExceeded extends Error {}

function concat(chunks: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.byteLength, 0))
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

export async function decompressXz(data: Uint8Array, limit: number): Promise<Uint8Array> {
  const { XzReadableStream } = await import('xz-decompress')
  const reader = new XzReadableStream(new Blob([data as BlobPart]).stream()).getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    if (value) {
      total += value.byteLength
      if (total > limit) {
        await reader.cancel()
        throw new LimitExceeded()
      }
      chunks.push(value)
    }
  }
  return concat(chunks)
}

export async function decompressZstd(data: Uint8Array, limit: number): Promise<Uint8Array> {
  const { Decompress } = await import('fzstd')
  const chunks: Uint8Array[] = []
  let total = 0
  const d = new Decompress((chunk: Uint8Array) => {
    total += chunk.byteLength
    if (total > limit) throw new LimitExceeded()
    chunks.push(chunk)
  })
  d.push(data, true)
  return concat(chunks)
}

export async function decompressBz2(data: Uint8Array, limit: number): Promise<Uint8Array> {
  const { decompress } = await import('./vendor/bz2')
  try {
    return decompress(data, true, limit)
  } catch (e) {
    if (e instanceof RangeError) throw new LimitExceeded()
    throw e
  }
}
