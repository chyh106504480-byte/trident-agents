import { memo, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import { parseMarkdown } from '../markdown.js'
import type { Block, InlineNode, ListBlock, ListItem } from '../markdown.js'

function Inline({ nodes }: { nodes: InlineNode[] }): ReactNode {
  return nodes.map((node, index) => {
    switch (node.type) {
      case 'text':
        return node.text
      case 'code':
        return <code key={index}>{node.text}</code>
      case 'strong':
        return (
          <strong key={index}>
            <Inline nodes={node.children} />
          </strong>
        )
      case 'em':
        return (
          <em key={index}>
            <Inline nodes={node.children} />
          </em>
        )
      case 'link':
        return (
          <a key={index} href={node.href} target="_blank" rel="noreferrer">
            <Inline nodes={node.children} />
          </a>
        )
    }
  })
}

function CodeBlock({ text }: { text: string }) {
  const [label, setLabel] = useState('复制')
  const copy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(text)
      setLabel('已复制')
    } catch {
      setLabel('复制失败')
    }
    // 复制结果只是瞬时反馈，随即回到「复制」，避免按钮永久停在中间态。
    setTimeout(() => setLabel('复制'), 1_500)
  }
  return (
    <div className="code-block">
      <button className="btn btn-ghost code-copy" type="button" onClick={() => void copy()}>
        {label}
      </button>
      <pre>{text}</pre>
    </div>
  )
}

/**
 * One list item. Memoised by `item.source` so a growing streamed list only
 * re-renders the trailing item whose text is still changing; completed items
 * (and their continuation blocks) keep their DOM untouched.
 */
const ListItemView = memo(
  function ListItemView({ item }: { item: ListItem }) {
    return (
      <li>
        <Inline nodes={item.children} />
        {item.blocks.length > 0 && (
          <div className="list-item-blocks">
            <Blocks blocks={item.blocks} />
          </div>
        )}
      </li>
    )
  },
  (previous, next) => previous.item.source === next.item.source,
)

function ListView({ block }: { block: ListBlock }) {
  const items = block.items.map((item, index) => (
    <ListItemView key={index} item={item} />
  ))
  return block.ordered ? <ol start={block.start}>{items}</ol> : <ul>{items}</ul>
}

function TableView({ headers, rows }: { headers: InlineNode[][]; rows: InlineNode[][][] }) {
  return (
    <table>
      <thead>
        <tr>
          {headers.map((cell, index) => (
            <th key={index}>
              <Inline nodes={cell} />
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.map((row, rowIndex) => (
          <tr key={rowIndex}>
            {row.map((cell, cellIndex) => (
              <td key={cellIndex}>
                <Inline nodes={cell} />
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  )
}

/**
 * One top-level block. Memoised by `block.source`, so while an answer streams,
 * only the trailing block whose source is still growing re-renders — earlier
 * completed blocks keep their DOM untouched even though every delta re-parses.
 */
const BlockView = memo(
  function BlockView({ block }: { block: Block }) {
    switch (block.type) {
      case 'paragraph':
        return (
          <p>
            <Inline nodes={block.children} />
          </p>
        )
      case 'heading': {
        const content = <Inline nodes={block.children} />
        if (block.level === 1) return <h1>{content}</h1>
        if (block.level === 2) return <h2>{content}</h2>
        if (block.level === 3) return <h3>{content}</h3>
        if (block.level === 4) return <h4>{content}</h4>
        if (block.level === 5) return <h5>{content}</h5>
        return <h6>{content}</h6>
      }
      case 'code':
        return <CodeBlock text={block.text} />
      case 'list':
        return <ListView block={block} />
      case 'blockquote':
        return (
          <blockquote>
            <Blocks blocks={block.children} />
          </blockquote>
        )
      case 'thematic-break':
        return <hr />
      case 'table':
        return <TableView headers={block.headers} rows={block.rows} />
    }
  },
  (previous, next) => previous.block.source === next.block.source,
)

function Blocks({ blocks }: { blocks: Block[] }) {
  return (
    <>
      {blocks.map((block, index) => (
        <BlockView key={index} block={block} />
      ))}
    </>
  )
}

/** Render an assistant answer's Markdown, re-rendering only when its text changes. */
export const Markdown = memo(function Markdown({ text }: { text: string }) {
  const blocks = useMemo(() => parseMarkdown(text), [text])
  return (
    <div className="markdown">
      <Blocks blocks={blocks} />
    </div>
  )
})
