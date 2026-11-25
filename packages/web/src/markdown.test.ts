import assert from 'node:assert/strict'
import test from 'node:test'
import { isSafeLinkUrl, parseMarkdown } from './markdown.ts'
import type { Block, InlineNode } from './markdown.ts'

type Paragraph = Extract<Block, { type: 'paragraph' }>
type Heading = Extract<Block, { type: 'heading' }>
type Code = Extract<Block, { type: 'code' }>
type List = Extract<Block, { type: 'list' }>
type Blockquote = Extract<Block, { type: 'blockquote' }>
type Table = Extract<Block, { type: 'table' }>

const textOf = (nodes: InlineNode[]): string =>
  nodes
    .map((node) => {
      if (node.type === 'text' || node.type === 'code') return node.text
      return textOf(node.children)
    })
    .join('')

test('paragraphs are kept as plain text', () => {
  const blocks = parseMarkdown('hello world')
  assert.equal(blocks.length, 1)
  assert.equal(blocks[0].type, 'paragraph')
  assert.equal(textOf((blocks[0] as Paragraph).children), 'hello world')
})

test('ATX headings map to their level', () => {
  const blocks = parseMarkdown('# one\n## two\n###### six')
  assert.deepEqual(blocks.map((block) => block.type), ['heading', 'heading', 'heading'])
  assert.deepEqual(blocks.map((block) => (block as Heading).level), [1, 2, 6])
  assert.equal(textOf((blocks[2] as Heading).children), 'six')
})

test('fenced code blocks keep the language and raw text', () => {
  const code = parseMarkdown('```js\nconst x = 1\n```')[0] as Code
  assert.equal(code.type, 'code')
  assert.equal(code.language, 'js')
  assert.equal(code.text, 'const x = 1')
})

test('tilde fenced code blocks are supported', () => {
  const code = parseMarkdown('~~~\nfoo\n~~~')[0] as Code
  assert.equal(code.type, 'code')
  assert.equal(code.language, '')
  assert.equal(code.text, 'foo')
})

test('an unclosed fence keeps everything to the end as code', () => {
  const code = parseMarkdown('```js\nconst x = 1')[0] as Code
  assert.equal(code.type, 'code')
  assert.equal(code.language, 'js')
  assert.equal(code.text, 'const x = 1')
})

test('unordered lists', () => {
  const list = parseMarkdown('- a\n- b')[0] as List
  assert.equal(list.type, 'list')
  assert.equal(list.ordered, false)
  assert.equal(list.items.length, 2)
  assert.equal(textOf(list.items[0].children), 'a')
  assert.equal(textOf(list.items[1].children), 'b')
})

test('ordered lists', () => {
  const list = parseMarkdown('1. a\n2. b')[0] as List
  assert.equal(list.ordered, true)
  assert.equal(list.start, 1)
  assert.equal(textOf(list.items[1].children), 'b')
})

test('ordered lists remember their starting number', () => {
  const list = parseMarkdown('3. a\n4. b')[0] as List
  assert.equal(list.ordered, true)
  assert.equal(list.start, 3)
  assert.equal(textOf(list.items[0].children), 'a')
})

test('nested lists are continuation blocks', () => {
  const list = parseMarkdown('- a\n  - b\n- c')[0] as List
  assert.equal(list.items.length, 2)
  assert.equal(list.items[0].blocks.length, 1)
  const nested = list.items[0].blocks[0] as List
  assert.equal(nested.type, 'list')
  assert.equal(textOf(nested.items[0].children), 'b')
  assert.equal(list.items[1].blocks.length, 0)
  assert.equal(textOf(list.items[1].children), 'c')
})

test('a list item keeps several nested lists in source order', () => {
  const list = parseMarkdown('- 父项\n  - 子项 A\n  1. 子项 B')[0] as List
  assert.equal(list.items.length, 1)
  const blocks = list.items[0].blocks as List[]
  assert.equal(blocks.length, 2)
  assert.equal(blocks[0].ordered, false)
  assert.equal(textOf(blocks[0].items[0].children), '子项 A')
  assert.equal(blocks[1].ordered, true)
  assert.equal(textOf(blocks[1].items[0].children), '子项 B')
})

test('completed list items keep a stable source while the list streams', () => {
  const one = parseMarkdown('- a')[0] as List
  const two = parseMarkdown('- a\n- b')[0] as List
  const three = parseMarkdown('- a\n- b\n- c')[0] as List
  assert.equal(one.items[0].source, '- a')
  assert.equal(two.items[0].source, '- a')
  assert.equal(three.items[0].source, '- a')
  assert.equal(two.items[1].source, '- b')
  assert.equal(three.items[1].source, '- b')

  // Only the trailing item still changes while its own line streams in.
  const growing = parseMarkdown('- a\n- b c')[0] as List
  assert.equal(growing.items[0].source, '- a')
  assert.notEqual(growing.items[1].source, '- b')
})

test('a fenced code block under a list item is a real code block', () => {
  const blocks = parseMarkdown(
    '1. 运行：\n   ```bash\n   npm test\n   npm run build\n   ```\n2. 下一步',
  )
  const list = blocks[0] as List
  assert.equal(list.type, 'list')
  assert.equal(list.items.length, 2)
  const code = list.items[0].blocks[0] as Code
  assert.equal(list.items[0].blocks.length, 1)
  assert.equal(code.type, 'code')
  assert.equal(code.language, 'bash')
  assert.equal(code.text, 'npm test\nnpm run build')
  assert.equal(textOf(list.items[1].children), '下一步')
})

test('a continuation after a list code block stays after that block', () => {
  const list = parseMarkdown(
    '1. 先装依赖：\n   ```bash\n   npm install\n   ```\n   装完再跑测试。\n2. 下一步',
  )[0] as List
  const blocks = list.items[0].blocks
  assert.deepEqual(blocks.map((block) => block.type), ['code', 'paragraph'])
  assert.equal((blocks[0] as Code).text, 'npm install')
  assert.equal(textOf((blocks[1] as Paragraph).children), '装完再跑测试。')
})

test('nested lists and code blocks keep their interleaved source order', () => {
  const list = parseMarkdown(
    '- 父项\n  - 子项 A\n  ```bash\n  echo between\n  ```\n  1. 子项 B',
  )[0] as List
  const blocks = list.items[0].blocks
  assert.deepEqual(blocks.map((block) => block.type), ['list', 'code', 'list'])
  assert.equal((blocks[0] as List).ordered, false)
  assert.equal((blocks[1] as Code).text, 'echo between')
  assert.equal((blocks[2] as List).ordered, true)
})

test('a continuation after a nested list becomes a following paragraph', () => {
  const list = parseMarkdown('- 父项\n  - 子项\n  子列表后的说明。')[0] as List
  const blocks = list.items[0].blocks
  assert.deepEqual(blocks.map((block) => block.type), ['list', 'paragraph'])
  assert.equal(textOf((blocks[1] as Paragraph).children), '子列表后的说明。')
})

test('a continuation directly after the marker stays inline', () => {
  const list = parseMarkdown('- 第一行\n  紧接着的续行')[0] as List
  assert.equal(list.items[0].blocks.length, 0)
  assert.equal(textOf(list.items[0].children), '第一行\n紧接着的续行')
})

test('continuations separated by code blocks remain separate paragraphs', () => {
  const list = parseMarkdown(
    '- 父项\n  - 子项\n  代码前的说明。\n  ```bash\n  echo test\n  ```\n  代码后的说明。\n  继续说明。',
  )[0] as List
  const blocks = list.items[0].blocks
  assert.deepEqual(blocks.map((block) => block.type), ['list', 'paragraph', 'code', 'paragraph'])
  assert.equal(textOf((blocks[1] as Paragraph).children), '代码前的说明。')
  assert.equal(textOf((blocks[3] as Paragraph).children), '代码后的说明。\n继续说明。')
})

test('an unclosed fence under a list item keeps the tail as code', () => {
  const list = parseMarkdown('1. x\n   ```\n   code')[0] as List
  assert.equal(list.items.length, 1)
  const code = list.items[0].blocks[0] as Code
  assert.equal(list.items[0].blocks.length, 1)
  assert.equal(code.type, 'code')
  assert.equal(code.text, 'code')
})

test('a top-level next item ends an unclosed fence under a list item', () => {
  const list = parseMarkdown('1. x\n   ```\n   code\n2. y')[0] as List
  assert.equal(list.items.length, 2)
  const code = list.items[0].blocks[0] as Code
  assert.equal(list.items[0].blocks.length, 1)
  assert.equal(code.text, 'code')
  assert.equal(textOf(list.items[1].children), 'y')
})

test('blockquotes parse their inner content', () => {
  const quote = parseMarkdown('> quoted')[0] as Blockquote
  assert.equal(quote.type, 'blockquote')
  assert.equal(quote.children.length, 1)
  assert.equal(quote.children[0].type, 'paragraph')
  assert.equal(textOf((quote.children[0] as Paragraph).children), 'quoted')
})

test('thematic breaks', () => {
  const blocks = parseMarkdown('---\n***\n___')
  assert.deepEqual(blocks.map((block) => block.type), [
    'thematic-break',
    'thematic-break',
    'thematic-break',
  ])
})

test('GFM tables parse headers and rows', () => {
  const table = parseMarkdown('| a | b |\n| --- | --- |\n| 1 | 2 |')[0] as Table
  assert.equal(table.type, 'table')
  assert.deepEqual(table.headers.map(textOf), ['a', 'b'])
  assert.equal(table.rows.length, 1)
  assert.deepEqual(table.rows[0].map(textOf), ['1', '2'])
})

test('tables pad short rows with empty cells', () => {
  const table = parseMarkdown('| a | b | c |\n| --- | --- | --- |\n| 1 |')[0] as Table
  assert.equal(table.headers.length, 3)
  assert.equal(table.rows[0].length, 3)
  assert.deepEqual(table.rows[0].map(textOf), ['1', '', ''])
})

test('inline code spans', () => {
  const paragraph = parseMarkdown('use `npm test` now')[0] as Paragraph
  assert.deepEqual(paragraph.children, [
    { type: 'text', text: 'use ' },
    { type: 'code', text: 'npm test' },
    { type: 'text', text: ' now' },
  ])
})

test('bold with **', () => {
  const paragraph = parseMarkdown('**bold**')[0] as Paragraph
  assert.deepEqual(paragraph.children, [
    { type: 'strong', children: [{ type: 'text', text: 'bold' }] },
  ])
})

test('italic with * and _', () => {
  const star = parseMarkdown('*italic*')[0] as Paragraph
  assert.deepEqual(star.children, [{ type: 'em', children: [{ type: 'text', text: 'italic' }] }])

  const underscore = parseMarkdown('_italic_')[0] as Paragraph
  assert.deepEqual(underscore.children, [{ type: 'em', children: [{ type: 'text', text: 'italic' }] }])
})

test('snake_case identifiers are not treated as emphasis', () => {
  const paragraph = parseMarkdown('调用 parse_markdown_text 和 load_events_by_seq')[0] as Paragraph
  assert.deepEqual(paragraph.children, [
    { type: 'text', text: '调用 parse_markdown_text 和 load_events_by_seq' },
  ])
})

test('a delimiter followed by whitespace cannot open emphasis', () => {
  const paragraph = parseMarkdown('x * y*')[0] as Paragraph
  assert.deepEqual(paragraph.children, [{ type: 'text', text: 'x * y*' }])
})

test('explicit links render with a whitelisted URL', () => {
  const paragraph = parseMarkdown('[docs](https://example.com/a)')[0] as Paragraph
  assert.deepEqual(paragraph.children, [
    { type: 'link', href: 'https://example.com/a', children: [{ type: 'text', text: 'docs' }] },
  ])
})

test('mailto: links are allowed', () => {
  const paragraph = parseMarkdown('[写信](mailto:a@example.com)')[0] as Paragraph
  assert.deepEqual(paragraph.children, [
    { type: 'link', href: 'mailto:a@example.com', children: [{ type: 'text', text: '写信' }] },
  ])
})

test('isSafeLinkUrl only allows http, https, and mailto', () => {
  assert.equal(isSafeLinkUrl('http://example.com'), true)
  assert.equal(isSafeLinkUrl('https://example.com'), true)
  assert.equal(isSafeLinkUrl('mailto:a@example.com'), true)
  assert.equal(isSafeLinkUrl('javascript:alert(1)'), false)
  assert.equal(isSafeLinkUrl('JavaScript:alert(1)'), false)
  assert.equal(isSafeLinkUrl('file:///etc/passwd'), false)
  assert.equal(isSafeLinkUrl('data:text/html,hi'), false)
  assert.equal(isSafeLinkUrl('vscode://open'), false)
  assert.equal(isSafeLinkUrl('../relative/path'), false)
})

test('bare http(s) URLs become links', () => {
  const paragraph = parseMarkdown('see https://example.com now')[0] as Paragraph
  assert.deepEqual(paragraph.children, [
    { type: 'text', text: 'see ' },
    { type: 'link', href: 'https://example.com', children: [{ type: 'text', text: 'https://example.com' }] },
    { type: 'text', text: ' now' },
  ])
})

test('bare URL drops trailing punctuation and keeps it as text', () => {
  const paragraph = parseMarkdown('见 https://example.com/path.')[0] as Paragraph
  assert.deepEqual(paragraph.children, [
    { type: 'text', text: '见 ' },
    { type: 'link', href: 'https://example.com/path', children: [{ type: 'text', text: 'https://example.com/path' }] },
    { type: 'text', text: '.' },
  ])
})

test('javascript: links stay plain text', () => {
  const paragraph = parseMarkdown('[click](javascript:alert(1))')[0] as Paragraph
  assert.deepEqual(paragraph.children, [
    { type: 'text', text: '[click](javascript:alert(1))' },
  ])
})

test('HTML tags are preserved as literal text', () => {
  const paragraph = parseMarkdown('<b>hi</b>')[0] as Paragraph
  assert.deepEqual(paragraph.children, [{ type: 'text', text: '<b>hi</b>' }])
})

test('unmatched * and _ are preserved as literal text', () => {
  const star = parseMarkdown('*unclosed')[0] as Paragraph
  assert.deepEqual(star.children, [{ type: 'text', text: '*unclosed' }])

  const underscore = parseMarkdown('_unclosed')[0] as Paragraph
  assert.deepEqual(underscore.children, [{ type: 'text', text: '_unclosed' }])
})

test('a nested list right after a continuation line is still a nested list', () => {
  const list = parseMarkdown('- 父项\n  补充说明\n  - 子项')[0] as List
  assert.equal(textOf(list.items[0].children), '父项\n补充说明')
  const blocks = list.items[0].blocks
  assert.deepEqual(blocks.map((block) => block.type), ['list'])
  assert.equal(textOf((blocks[0] as List).items[0].children), '子项')
})
