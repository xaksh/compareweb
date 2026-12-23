export interface LibarchiveEntry { file: { name: string; size: number }; path: string }

export interface LibarchiveReader {
  hasEncryptedData(): Promise<boolean | null>
  getFilesArray(): Promise<LibarchiveEntry[]>
  extractFiles(): Promise<unknown>
  close(): Promise<void>
}

export type LibarchiveOpener = (file: File) => Promise<LibarchiveReader>

let opener: LibarchiveOpener = async (file) => {
  const { Archive } = await import('libarchive.js')
  Archive.init({ workerUrl: '/vendor/libarchive/worker-bundle.js' })
  return (await Archive.open(file)) as unknown as LibarchiveReader
}

export function setLibarchiveOpener(fn: LibarchiveOpener): void {
  opener = fn
}

export function currentOpener(): LibarchiveOpener {
  return opener
}

export function openWithLibarchive(file: File): Promise<LibarchiveReader> {
  return opener(file)
}

export function repairName(name: string): string {
  let hasHigh = false
  for (let i = 0; i < name.length; i++) {
    const code = name.charCodeAt(i)
    if (code >= 256) return name
    if (code >= 128) hasHigh = true
  }
  if (!hasHigh) return name
  const bytes = new Uint8Array(name.length)
  for (let i = 0; i < name.length; i++) bytes[i] = name.charCodeAt(i)
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return name
  }
}
