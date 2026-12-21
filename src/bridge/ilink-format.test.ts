import { assert, test } from 'orca/testing'
import {
  MAX_MESSAGE_LENGTH,
  cleanFileLinksForWeixin,
  extractAssistantText,
  isNoReplyText,
  normalizeMarkdownForWeixin,
  splitMarkdownBlocks,
  splitWeixinChunks,
  stripNoReplySuffix,
  wrapLine
} from './ilink-format'

test('file links become inline code or a labelled filename', () => {
  assert.equal(
    cleanFileLinksForWeixin('see [report.pdf](file:///tmp/out/report.pdf)'),
    'see `report.pdf`'
  )
  assert.equal(
    cleanFileLinksForWeixin('[报告](file:///C:/Users/a/%E6%96%87%E4%BB%B6.txt)'),
    '报告（`文件.txt`）'
  )
  // A label already wrapped in backticks is kept as-is.
  assert.equal(cleanFileLinksForWeixin('[`keep`](file:///tmp/a.txt)'), '`keep`')
  // A label containing a slash is wrapped in backticks instead of showing the path.
  assert.equal(cleanFileLinksForWeixin('[dir/name](file:///tmp/x)'), '`dir/name`')
  assert.equal(cleanFileLinksForWeixin('plain text'), 'plain text')
})

test('normalize collapses blank runs outside fences and preserves code blocks', () => {
  const input = 'first\n\n\n\nsecond\n```ts\nconst a = 1\n\n\n\nconst b = 2\n```\n\n\n\ntail'
  const normalized = normalizeMarkdownForWeixin(input)
  assert.equal(
    normalized,
    'first\n\nsecond\n```ts\nconst a = 1\n\n\n\nconst b = 2\n```\n\ntail'
  )
  assert.equal(normalizeMarkdownForWeixin('   \n\n  '), '')
})

test('long lines wrap at 120 without breaking long words; tables and code stay intact', () => {
  const longWord = 'x'.repeat(130)
  const wrapped = wrapLine(`${'word '.repeat(30)}end`, 120)
  assert.ok(wrapped.length > 1)
  for (const line of wrapped) assert.ok(line.length <= 120)
  assert.equal(wrapped.join(' ').replace(/\s+/g, ' '), `${'word '.repeat(30)}end`.replace(/\s+/g, ' '))

  // break_long_words=False: an over-long URL is not split.
  assert.deepEqual(wrapLine(`prefix ${longWord} suffix`, 120), ['prefix', longWord, 'suffix'])

  const table = `| ${'a'.repeat(130)} | b |\n| --- | --- |`
  assert.equal(normalizeMarkdownForWeixin(table), table)
  const fence = '```\n' + 'y'.repeat(130) + '\n```'
  assert.equal(normalizeMarkdownForWeixin(fence), fence)
  const paragraph = Array.from({ length: 100 }, () => '汉字').join(' ')
  const lines = normalizeMarkdownForWeixin(paragraph).split('\n')
  assert.ok(lines.length > 1)
  assert.equal(lines.join(' '), paragraph)
  for (const line of lines) assert.ok(line.length <= 120)
})

test('splitMarkdownBlocks separates fenced code blocks and blank-line paragraphs', () => {
  const blocks = splitMarkdownBlocks('para one\n\n```\ncode\n\nmore\n```\n\npara two')
  assert.deepEqual(blocks, ['para one', '```\ncode\n\nmore\n```', 'para two'])
})

test('splitWeixinChunks keeps short text as one chunk and empty text as none', () => {
  assert.deepEqual(splitWeixinChunks('hello'), ['hello'])
  assert.deepEqual(splitWeixinChunks(''), [])
  assert.deepEqual(splitWeixinChunks('  \n\n '), [])
})

test('splitWeixinChunks packs blocks and splits oversized blocks within 2000 chars', () => {
  const blocks = Array.from({ length: 5 }, (_, i) => `block ${i} ` + 'a'.repeat(700))
  const chunks = splitWeixinChunks(blocks.join('\n\n'))
  assert.ok(chunks.length >= 2)
  for (const chunk of chunks) assert.ok(chunk.length <= MAX_MESSAGE_LENGTH)
  assert.equal(chunks.join('\n\n').replace(/\s+/g, ' '), blocks.join('\n\n').replace(/\s+/g, ' '))

  const longLine = 'z'.repeat(4500)
  const sliced = splitWeixinChunks(longLine)
  assert.deepEqual(
    sliced.map((chunk) => chunk.length),
    [2000, 2000, 500]
  )
  assert.equal(sliced.join(''), longLine)

  const lines = Array.from({ length: 100 }, (_, i) => `line ${i} ` + 'b'.repeat(40)).join('\n')
  const lineChunks = splitWeixinChunks(lines)
  assert.ok(lineChunks.length >= 2)
  for (const chunk of lineChunks) {
    assert.ok(chunk.length <= MAX_MESSAGE_LENGTH)
    for (const line of chunk.split('\n')) assert.ok(line.startsWith('line '))
  }
  assert.equal(lineChunks.join('\n'), lines)
})

test('assistant reply cleanup strips WX_FILE tags, trailing NO_REPLY and detects pure NO_REPLY', () => {
  assert.equal(isNoReplyText(' NO_REPLY '), true)
  assert.equal(isNoReplyText('hi NO_REPLY'), false)
  assert.equal(stripNoReplySuffix('hello\n\nNO_REPLY'), 'hello')
  assert.equal(stripNoReplySuffix('hello NO_REPLY'), 'hello NO_REPLY')

  const pure = extractAssistantText('NO_REPLY')
  assert.deepEqual(pure, { text: '', fileTags: [], noReply: true })

  const withFile = extractAssistantText('给你文件 [WX_FILE:C:\\tmp\\报告.pdf] 请查收\nNO_REPLY')
  assert.equal(withFile.noReply, false)
  assert.deepEqual(withFile.fileTags, ['C:\\tmp\\报告.pdf'])
  assert.equal(withFile.text, '给你文件  请查收')

  const onlyFile = extractAssistantText('[WX_FILE:/tmp/a.txt]')
  assert.equal(onlyFile.noReply, false)
  assert.equal(onlyFile.text, '')
  assert.deepEqual(onlyFile.fileTags, ['/tmp/a.txt'])
})
