import { splitLines, type DiffRow } from './diff'

/**
 * Copy one change group from `source` into the other side and return the new
 * text of the target side.
 *
 * `rows` must be the full row list the group came from: when the target side has
 * no lines in the group (a pure insertion), the insertion point is found from
 * the nearest earlier row that has a target-side line number.
 */
export function applyGroup(target: string, rows: DiffRow[], group: number, source: 'left' | 'right'): string {
  const tgtNo = (r: DiffRow) => (source === 'left' ? r.rightNo : r.leftNo)
  const srcNo = (r: DiffRow) => (source === 'left' ? r.leftNo : r.rightNo)
  const srcText = (r: DiffRow) => (source === 'left' ? r.left : r.right)

  const first = rows.findIndex((r) => r.group === group)
  if (first < 0) return target
  const groupRows = rows.filter((r) => r.group === group)
  const sourceLines = groupRows.filter((r) => srcNo(r) != null).map(srcText)
  const targetNos = groupRows.map(tgtNo).filter((n): n is number => n != null)

  const lines = splitLines(target)
  let start: number
  let del: number
  if (targetNos.length) {
    start = Math.min(...targetNos) - 1
    del = Math.max(...targetNos) - Math.min(...targetNos) + 1
  } else {
    // Pure insertion: go just after the closest preceding target-side line.
    start = 0
    for (let i = first - 1; i >= 0; i--) {
      const n = tgtNo(rows[i])
      if (n != null) { start = n; break }
    }
    del = 0
  }
  lines.splice(start, del, ...sourceLines)
  const trailing = target.endsWith('\n') || (target === '' && sourceLines.length > 0) ? '\n' : ''
  return lines.join('\n') + (lines.length ? trailing : '')
}
