import hljs from 'highlight.js/lib/common'

// Importing lib/common registers the ~40 most common languages without the
// full 190-language bundle.
const cache = new Map<string, string>()

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/** Highlight one line. Multi-line constructs are approximated line-by-line. */
export function highlightLine(line: string, lang: string): string {
  if (!line) return ' '
  const key = `${lang}\0${line}`
  const hit = cache.get(key)
  if (hit) return hit
  let out: string
  if (lang !== 'plaintext' && hljs.getLanguage(lang)) {
    try {
      out = hljs.highlight(line, { language: lang, ignoreIllegals: true }).value
    } catch {
      out = escapeHtml(line)
    }
  } else {
    out = escapeHtml(line)
  }
  if (cache.size > 20000) cache.clear()
  cache.set(key, out)
  return out
}

export function languageLabel(lang: string): string {
  return lang === 'plaintext' ? 'Plain text' : lang
}
