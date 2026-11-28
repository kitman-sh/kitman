import type { TaskLink } from '@kitman/core'
import { ScrollableLinesPanel } from './scrollable-panel'

type LinkListProps = {
  readonly links: readonly TaskLink[]
  readonly focused?: boolean | undefined
  readonly flexGrow?: number | undefined
  readonly flexShrink?: number | undefined
  readonly minHeight?: number | `${number}%` | undefined
  readonly scrollOffset?: number | undefined
  readonly visibleLineCount?: number | undefined
}

export function LinkList(props: LinkListProps) {
  return (
    <ScrollableLinesPanel
      title="Links"
      focused={props.focused}
      flexGrow={props.flexGrow}
      flexShrink={props.flexShrink}
      minHeight={props.minHeight}
      lines={props.links.map(link => ({ text: linkLine(link) }))}
      scrollOffset={props.scrollOffset}
      visibleLineCount={props.visibleLineCount ?? 4}
      emptyText="No delivery artifacts linked."
    />
  )
}

function linkLine(link: TaskLink) {
  const external = link.externalId === undefined ? '' : ` | external:${link.externalId}`

  return `${link.kind.padEnd(13)} | ${link.provider ?? 'generic'}${external} | ${link.title ?? compactUrl(link.url)} | ${link.createdByActorType}:${link.createdByActorId} | ${compactTimestamp(link.createdAt)}`
}

function compactUrl(url: string) {
  return url.length <= 72 ? url : `${url.slice(0, 69)}...`
}

function compactTimestamp(value: string) {
  return value.slice(0, 16).replace('T', ' ')
}
