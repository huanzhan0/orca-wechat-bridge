// Markdown normalization and message chunking for WeChat text replies.
// Behavior mirrors orca-im-bridge weixin/ilink.py:400-534 (MIT License), which reverse-engineered
// the iLink/ClawBot protocol. Kept dependency-free so it can be unit-tested in plain Node.

export const WEIXIN_COPY_LINE_WIDTH = 120
export const MAX_MESSAGE_LENGTH = 2000

const FILE_LINK_RE = /\[([^\]]+)\]\(file:\/\/([^)]+)\)/g
const FENCE_RE = /^```([^\n`]*)\s*$/
const TABLE_RULE_RE = /^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/
const WX_FILE_TAG_RE = /\[WX_FILE:([^\]]+)\]/g
const NO_REPLY_SUFFIX_RE = /(?:\s*\n\s*)+NO_REPLY\s*$/

export interface MarkdownLine {
  line: string
  isFence: boolean
  inCodeBlock: boolean
}

function decodeFileUrlPath(raw: string): string {
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}

function basenameOf(filePath: string): string {
  const parts = filePath.split(/[\\/]/).filter((part) => part.length > 0)
  return parts.length > 0 ? parts[parts.length - 1] : filePath
}

/** Convert `[label](file:///abs/path)` so mobile WeChat does not render broken links. */
export function cleanFileLinksForWeixin(content: string): string {
  return content.replace(FILE_LINK_RE, (_match, labelRaw: string, pathRaw: string) => {
    const label = String(labelRaw).trim()
    const rawPath = decodeFileUrlPath(String(pathRaw).trim())
    if (label.startsWith('`') && label.endsWith('`')) return label
    if (label === basenameOf(rawPath) || label.includes('/')) return '`' + label + '`'
    return `${label}（\`${basenameOf(rawPath)}\`）`
  })
}

/** Walk markdown lines while tracking fenced code blocks, matching upstream `_walk_markdown_lines`. */
export function* walkMarkdownLines(content: string): Generator<MarkdownLine> {
  let inCodeBlock = false
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trimEnd()
    const isFence = FENCE_RE.test(line.trim())
    yield { line, isFence, inCodeBlock }
    if (isFence) inCodeBlock = !inCodeBlock
  }
}

/**
 * Port of Python `textwrap.wrap(line, width, break_long_words=False, break_on_hyphens=False,
 * replace_whitespace=False, drop_whitespace=True)`. Whitespace runs are kept as chunk separators;
 * a word longer than `width` is left intact on its own line.
 */
export function wrapLine(line: string, width: number = WEIXIN_COPY_LINE_WIDTH): string[] {
  const chunks = line.match(/\s+|\S+/g) ?? []
  const lines: string[] = []
  let current = ''
  const flush = (): void => {
    lines.push(current.replace(/\s+$/, ''))
    current = ''
  }
  let pendingWhitespace = ''
  for (const chunk of chunks) {
    if (/^\s+$/.test(chunk)) {
      if (current === '') continue
      if (current.length + chunk.length <= width) {
        current += chunk
        pendingWhitespace = ''
      } else {
        pendingWhitespace = chunk
      }
      continue
    }
    if (current === '') {
      current = chunk
      pendingWhitespace = ''
      continue
    }
    const separator = pendingWhitespace
    pendingWhitespace = ''
    if (separator !== '' && current.length + separator.length + chunk.length <= width) {
      current += separator + chunk
      continue
    }
    if (separator === '' && current.length + chunk.length <= width) {
      current += chunk
      continue
    }
    flush()
    current = chunk
  }
  if (current !== '' || lines.length === 0) {
    lines.push(current.replace(/\s+$/, ''))
  }
  return lines.length > 0 ? lines : [line]
}

/** Normalize markdown for WeChat: clean file links, collapse blank runs, wrap long lines. */
export function normalizeMarkdownForWeixin(content: string): string {
  const cleaned = cleanFileLinksForWeixin(content ?? '')
  const result: string[] = []
  let blankRun = 0
  for (const { line, isFence, inCodeBlock } of walkMarkdownLines(cleaned)) {
    if (!isFence && !inCodeBlock && line.trim() === '') {
      blankRun += 1
      if (blankRun <= 1) result.push('')
      continue
    }
    if (isFence || !inCodeBlock) blankRun = 0
    result.push(line)
  }
  const normalized = result.join('\n').trim()
  if (!normalized) return ''
  const wrapped: string[] = []
  for (const { line, isFence, inCodeBlock } of walkMarkdownLines(normalized)) {
    const stripped = line.trim()
    const keep =
      isFence ||
      inCodeBlock ||
      line.length <= WEIXIN_COPY_LINE_WIDTH ||
      stripped === '' ||
      stripped.startsWith('|') ||
      TABLE_RULE_RE.test(stripped)
    if (keep) {
      wrapped.push(line)
    } else {
      const parts = wrapLine(line, WEIXIN_COPY_LINE_WIDTH)
      if (parts.length > 0) wrapped.push(...parts)
      else wrapped.push(line)
    }
  }
  return wrapped.join('\n').trim()
}

/** Split normalized markdown into blank-line / code-fence blocks. */
export function splitMarkdownBlocks(content: string): string[] {
  const blocks: string[] = []
  let current: string[] = []
  const flush = (): void => {
    if (current.length > 0) {
      blocks.push(current.join('\n').trim())
      current = []
    }
  }
  for (const { line, isFence, inCodeBlock } of walkMarkdownLines(content)) {
    if (isFence && !inCodeBlock) flush()
    if (isFence || inCodeBlock || line.trim() !== '') current.push(line)
    else flush()
    if (isFence && inCodeBlock) flush()
  }
  flush()
  return blocks.filter((block) => block.length > 0)
}

/** Normalize and split a reply into WeChat-sized chunks (<= 2000 characters each). */
export function splitWeixinChunks(content: string, maxLength: number = MAX_MESSAGE_LENGTH): string[] {
  const formatted = normalizeMarkdownForWeixin(content)
  if (!formatted) return []
  if (formatted.length <= maxLength) return [formatted]
  const blocks = splitMarkdownBlocks(formatted)
  const chunks: string[] = []
  let current = ''
  for (const block of blocks) {
    const candidate = current ? `${current}\n\n${block}` : block
    if (candidate.length <= maxLength) {
      current = candidate
      continue
    }
    if (current) {
      chunks.push(current)
      current = ''
    }
    if (block.length <= maxLength) {
      current = block
      continue
    }
    // Oversized single block: pack lines, slice any single line that is itself too long.
    const lines = block.split(/\r?\n/)
    let buffer: string[] = []
    let bufferLength = 0
    const flushBuffer = (): void => {
      if (buffer.length > 0) {
        chunks.push(buffer.join('\n'))
        buffer = []
        bufferLength = 0
      }
    }
    for (const line of lines) {
      if (line.length > maxLength) {
        flushBuffer()
        for (let i = 0; i < line.length; i += maxLength) {
          chunks.push(line.slice(i, i + maxLength))
        }
        continue
      }
      const added = line.length + (buffer.length > 0 ? 1 : 0)
      if (buffer.length > 0 && bufferLength + added > maxLength) {
        flushBuffer()
        buffer = [line]
        bufferLength = line.length
        continue
      }
      buffer.push(line)
      bufferLength += added
    }
    if (buffer.length > 0) current = buffer.join('\n')
  }
  if (current) chunks.push(current)
  return chunks.filter((chunk) => chunk.trim() !== '')
}

export function isNoReplyText(text: string): boolean {
  return (text ?? '').trim() === 'NO_REPLY'
}

export function stripNoReplySuffix(text: string): string {
  return (text ?? '').replace(NO_REPLY_SUFFIX_RE, '').trim()
}

export interface AssistantTextParts {
  text: string
  fileTags: string[]
  noReply: boolean
}

/**
 * Prepare an assistant message for WeChat delivery: extract `[WX_FILE:...]` attachment tags,
 * strip them from the text, strip a trailing NO_REPLY marker and detect a pure NO_REPLY reply.
 */
export function extractAssistantText(raw: string): AssistantTextParts {
  const fileTags: string[] = []
  const withoutTags = (raw ?? '').replace(WX_FILE_TAG_RE, (_match, pathRaw: string) => {
    const path = String(pathRaw)
      .trim()
      .replace(/^[\s`"']+|[\s`"']+$/g, '')
    if (path) fileTags.push(path)
    return ''
  })
  const cleaned = stripNoReplySuffix(withoutTags.trim())
  if (isNoReplyText(cleaned)) return { text: '', fileTags, noReply: true }
  return { text: cleaned, fileTags, noReply: false }
}
