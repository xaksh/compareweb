/** A file plus its path relative to the folder that was picked or dropped. */
export interface RelFile {
  file: File
  path: string
}

/** Files from an <input webkitdirectory>: strip the top folder from webkitRelativePath. */
export function fromInputFiles(files: FileList | File[]): RelFile[] {
  return Array.from(files).map((file) => {
    const rel = (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name
    return { file, path: rel.split('/').slice(1).join('/') || file.name }
  })
}

// Minimal shapes of the (non-standard but universally supported) File System Entry API,
// so the walker can be unit-tested with plain objects.
export interface FileEntryLike {
  isFile: true
  isDirectory: false
  name: string
  file: (ok: (f: File) => void, err?: (e: unknown) => void) => void
}
export interface DirEntryLike {
  isFile: false
  isDirectory: true
  name: string
  createReader: () => { readEntries: (ok: (entries: EntryLike[]) => void, err?: (e: unknown) => void) => void }
}
export type EntryLike = FileEntryLike | DirEntryLike

async function readAllEntries(dir: DirEntryLike): Promise<EntryLike[]> {
  const reader = dir.createReader()
  const out: EntryLike[] = []
  // readEntries returns results in batches (100 in Chrome) until an empty batch.
  for (;;) {
    const batch = await new Promise<EntryLike[]>((ok, err) => reader.readEntries(ok, err))
    if (!batch.length) return out
    out.push(...batch)
  }
}

async function walk(entry: EntryLike, prefix: string, out: RelFile[]): Promise<void> {
  if (entry.isFile) {
    const file = await new Promise<File>((ok, err) => entry.file(ok, err))
    out.push({ file, path: prefix + entry.name })
    return
  }
  for (const child of await readAllEntries(entry)) await walk(child, `${prefix}${entry.name}/`, out)
}

/**
 * Files from a drag-and-drop. A single dropped folder is treated as the root (its
 * name is not part of the paths), matching what the folder picker produces.
 */
export async function fromDroppedEntries(entries: EntryLike[]): Promise<RelFile[]> {
  const out: RelFile[] = []
  if (entries.length === 1 && entries[0].isDirectory) {
    for (const child of await readAllEntries(entries[0])) await walk(child, '', out)
  } else {
    for (const e of entries) await walk(e, '', out)
  }
  return out
}

/** Pull entries out of a drop event (call synchronously inside the handler). */
export function entriesFromDataTransfer(dt: DataTransfer): EntryLike[] {
  return Array.from(dt.items)
    .map((item) => item.webkitGetAsEntry?.() as EntryLike | null | undefined)
    .filter((e): e is EntryLike => !!e)
}
