import { createPatch, diffArrays, diffWordsWithSpace } from 'diff'

export interface DiffOptions {
  ignoreWhitespace: boolean
  ignoreCase: boolean
  ignoreBlankLines: boolean
  contextLines: number // 0 = show everything
}

export const defaultDiffOptions: DiffOptions = {
  ignoreWhitespace: false,
  ignoreCase: false,
  ignoreBlankLines: false,
  contextLines: 0,
}

export type RowType = 'equal' | 'removed' | 'added' | 'changed' | 'blank'

export interface WordPart {
  text: string
  added?: boolean
  removed?: boolean
}

export interface DiffRow {
  id: number
  type: RowType
  leftNo: number | null
  rightNo: number | null
  left: string
  right: string
  /** word-level parts, only for paired 'changed' rows */
  leftWords?: WordPart[]
  rightWords?: WordPart[]
  /** change-group index for navigation / gutter markers */
  group: number
  hunk?: number
}

export interface DiffStats {
  added: number
  removed: number
  changed: number
  equal: number
  groups: number
  hunks: number
}

export interface ComputedDiff {
  rows: DiffRow[]
  stats: DiffStats
  truncated: boolean
}

export function splitLines(text: string): string[] {
  if (text === '') return []
  const lines = text.split('\n')
  // A trailing newline terminates the last line; it is not an extra empty line.
  if (lines[lines.length - 1] === '') lines.pop()
  return lines.map((l) => (l.endsWith('\r') ? l.slice(0, -1) : l))
}

function normalize(line: string, opts: DiffOptions): string {
  let v = line
  if (opts.ignoreWhitespace) v = v.trim().replace(/\s+/g, ' ')
  if (opts.ignoreCase) v = v.toLowerCase()
  return v
}

function linesEqual(a: string, b: string, opts: DiffOptions): boolean {
  if (opts.ignoreBlankLines && a.trim() === '' && b.trim() === '') return true
  return normalize(a, opts) === normalize(b, opts)
}

function wordDiff(a: string, b: string, ignoreCase: boolean): { left: WordPart[]; right: WordPart[] } {
  const parts = diffWordsWithSpace(a, b, { ignoreCase })
  const left: WordPart[] = []
  const right: WordPart[] = []
  for (const p of parts) {
    if (p.added) right.push({ text: p.value, added: true })
    else if (p.removed) left.push({ text: p.value, removed: true })
    else {
      left.push({ text: p.value })
      right.push({ text: p.value })
    }
  }
  return { left, right }
}

/**
 * Line-based diff via jsdiff's Myers implementation over arrays, aligned into
 * side-by-side rows. Removed/added runs that sit next to each other are paired
 * into 'changed' rows (with word-level detail) up to the shorter run.
 */
export function computeDiff(leftText: string, rightText: string, opts: DiffOptions): ComputedDiff {
  const leftLines = splitLines(leftText)
  const rightLines = splitLines(rightText)
  // When blank lines are ignored, diff the non-blank lines only, but keep
  // each line's original number for display.
  const toTokens = (lines: string[]) =>
    lines.map((text, i) => ({ text, no: i + 1 })).filter((t) => !(opts.ignoreBlankLines && t.text.trim() === ''))
  const leftTokens = toTokens(leftLines)
  const rightTokens = toTokens(rightLines)
  const changes = diffArrays(leftTokens, rightTokens, {
    comparator: (a, b) => linesEqual(a.text, b.text, opts),
    oneChangePerToken: true,
  })

  const raw: Omit<DiffRow, 'id' | 'group' | 'hunk'>[] = []
  let li = 0
  let ri = 0
  for (let i = 0; i < changes.length; i++) {
    const c = changes[i]
    if (!c.added && !c.removed) {
      for (const t of c.value) {
        raw.push({ type: 'equal', leftNo: leftTokens[li++]!.no, rightNo: rightTokens[ri++]!.no, left: t.text, right: t.text })
      }
      continue
    }
    if (c.removed) {
      const next = changes[i + 1]
      const paired = next?.added ? Math.min(c.value.length, next.value.length) : 0
      for (let k = 0; k < paired; k++) {
        const { left, right } = wordDiff(c.value[k].text, next!.value[k].text, opts.ignoreCase)
        raw.push({ type: 'changed', leftNo: c.value[k].no, rightNo: next!.value[k].no, left: c.value[k].text, right: next!.value[k].text, leftWords: left, rightWords: right })
      }
      for (let k = paired; k < c.value.length; k++) {
        raw.push({ type: 'removed', leftNo: c.value[k].no, rightNo: null, left: c.value[k].text, right: '' })
      }
      if (next?.added) {
        for (let k = paired; k < next.value.length; k++) {
          raw.push({ type: 'added', leftNo: null, rightNo: next.value[k].no, left: '', right: next.value[k].text })
        }
        ri += next.value.length
        i++ // consumed the added run
      }
      li += c.value.length
    } else if (c.added) {
      for (const t of c.value) raw.push({ type: 'added', leftNo: null, rightNo: t.no, left: '', right: t.text })
      ri += c.value.length
    }
  }

  // Assign change groups (contiguous non-equal rows) and hunk numbers.
  let group = -1
  let hunk = -1
  let inGroup = false
  const rows: DiffRow[] = raw.map((r, idx) => {
    if (r.type === 'equal') inGroup = false
    else if (!inGroup) {
      group++
      hunk++
      inGroup = true
    }
    return { ...r, id: idx, group: r.type === 'equal' ? -1 : group, hunk: r.type === 'equal' ? -1 : hunk }
  })

  let out = rows
  let truncated = false
  if (opts.contextLines > 0) {
    truncated = true
    const keep = new Set<number>()
    for (let i = 0; i < rows.length; i++) {
      if (rows[i].type !== 'equal') {
        for (let j = Math.max(0, i - opts.contextLines); j <= Math.min(rows.length - 1, i + opts.contextLines); j++) keep.add(j)
      }
    }
    // Insert 'blank' separators where context was elided.
    out = []
    let prevKept = true
    rows.forEach((r, i) => {
      if (!keep.has(i)) {
        if (prevKept) {
          out.push({ id: -1 - out.length, type: 'blank', leftNo: null, rightNo: null, left: '', right: '', group: -1, hunk: -1 })
        }
        prevKept = false
        return
      }
      out.push(r)
      prevKept = true
    })
    truncated = out.length < rows.length
  }

  const stats: DiffStats = {
    added: raw.filter((r) => r.type === 'added').length,
    removed: raw.filter((r) => r.type === 'removed').length,
    changed: raw.filter((r) => r.type === 'changed').length,
    equal: raw.filter((r) => r.type === 'equal').length,
    groups: group + 1,
    hunks: hunk + 1,
  }
  return { rows: out, stats, truncated }
}

export function unifiedPatch(left: string, right: string, leftName: string, _rightName: string): string {
  return createPatch(leftName, left, right, '', '', { context: 3 })
}

export function languageFromName(name: string): string {
  const ext = name.split('.').pop()?.toLowerCase() ?? ''
  const map: Record<string, string> = {
    js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript',
    ts: 'typescript', tsx: 'typescript', py: 'python', rb: 'ruby', go: 'go',
    rs: 'rust', java: 'java', kt: 'kotlin', swift: 'swift', c: 'c', h: 'c',
    cpp: 'cpp', cc: 'cpp', hpp: 'cpp', cs: 'csharp', php: 'php', sh: 'bash',
    bash: 'bash', json: 'json', yaml: 'yaml', yml: 'yaml', toml: 'ini', xml: 'xml',
    html: 'xml', htm: 'xml', css: 'css', scss: 'scss', sql: 'sql', md: 'markdown',
    lua: 'lua', pl: 'perl', r: 'r', dockerfile: 'dockerfile', tf: 'hcl',
  }
  return map[ext] ?? 'plaintext'
}

export function isBinaryName(name: string): boolean {
  const ext = name.split('.').pop()?.toLowerCase() ?? ''
  return ['png', 'jpg', 'jpeg', 'gif', 'webp', 'ico', 'pdf', 'zip', 'tar', 'gz', '7z', 'rar', 'exe', 'dll', 'so', 'dylib', 'wasm', 'mp3', 'mp4', 'mov', 'avi', 'woff', 'woff2', 'ttf', 'eot', 'class', 'jar'].includes(ext)
}

export async function hashText(text: string): Promise<string> {
  const data = new TextEncoder().encode(text)
  const digest = await crypto.subtle.digest('SHA-256', data)
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / 1024 / 1024).toFixed(2)} MB`
}
