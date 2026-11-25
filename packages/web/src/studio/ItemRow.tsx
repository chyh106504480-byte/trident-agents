import { memo } from 'react'
import { EmployeeRow, MessageContent, Note, ThoughtLine, ToolLine, UserMessage } from './Messages.js'
import type { StudioAgent } from './Avatar.js'
import { sameItem, type TranscriptItem } from './conversation-data.js'

type Props = {
  item: TranscriptItem
  agent: StudioAgent
  lead: boolean
  open: boolean
  className: string
  fresh: number | null
  setItemRef: (key: string) => (element: HTMLElement | null) => void
  toggle: (key: string) => () => void
}

/**
 * One transcript row. Memoised because every streamed token re-folds the whole log into fresh
 * item objects; without this a long conversation re-renders every row per token. The callback
 * props only close over the item key and stable setters, so they are left out of the comparison.
 */
export const ItemRow = memo(
  function ItemRow({ item, agent, lead, open, className, fresh, setItemRef, toggle }: Props) {
    if (item.kind === 'message') {
      if (item.role === 'user') {
        return <UserMessage content={item.content} className={className} itemRef={setItemRef(item.key)} fresh={fresh} />
      }
      return (
        <EmployeeRow agent={agent} avatar who className={className} itemRef={setItemRef(item.key)} fresh={fresh}>
          <MessageContent content={item.content} markdown />
        </EmployeeRow>
      )
    }
    if (item.kind === 'thought') {
      return (
        <ThoughtLine
          agent={agent}
          avatar={lead}
          text={item.text}
          live={false}
          open={open}
          onToggle={toggle(item.key)}
          className={className}
          itemRef={setItemRef(item.key)}
          fresh={fresh}
        />
      )
    }
    if (item.kind === 'tool') {
      return (
        <ToolLine
          agent={agent}
          avatar={lead}
          tool={item}
          open={open}
          onToggle={toggle(item.key)}
          className={className}
          itemRef={setItemRef(item.key)}
          fresh={fresh}
        />
      )
    }
    return (
      <Note agent={agent} avatar={lead} role="alert">
        {item.message}
      </Note>
    )
  },
  (prev, next) =>
    prev.agent === next.agent &&
    prev.lead === next.lead &&
    prev.open === next.open &&
    prev.className === next.className &&
    prev.fresh === next.fresh &&
    sameItem(prev.item, next.item),
)
