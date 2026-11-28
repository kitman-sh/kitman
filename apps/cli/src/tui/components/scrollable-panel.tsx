import { For, type JSX } from 'solid-js'

type Size = number | 'auto' | `${number}%`

type ScrollablePanelProps = {
  readonly title: string
  readonly children?: JSX.Element | undefined
  readonly focused?: boolean | undefined
  readonly borderColor?: string | undefined
  readonly bottomTitle?: string | undefined
  readonly width?: Size | undefined
  readonly height?: Size | undefined
  readonly minHeight?: Size | undefined
  readonly maxHeight?: Size | undefined
  readonly flexGrow?: number | undefined
  readonly flexShrink?: number | undefined
  readonly flexBasis?: number | 'auto' | undefined
  readonly gap?: number | undefined
  readonly stickyScroll?: boolean | undefined
  readonly onMouseDown?: (() => void) | undefined
  readonly onMouseDrag?: (() => void) | undefined
  readonly onMouseDrop?: (() => void) | undefined
}

export function ScrollablePanel(props: ScrollablePanelProps) {
  const focused = () => props.focused === true

  return (
    <box
      flexDirection="column"
      width={props.width ?? '100%'}
      flexShrink={props.flexShrink ?? 1}
      border
      borderColor={focused() ? 'cyan' : (props.borderColor ?? 'gray')}
      focusedBorderColor="cyan"
      focused={focused()}
      focusable
      overflow="hidden"
      paddingX={1}
      gap={props.gap ?? 0}
      title={focused() ? `${props.title} [scroll]` : props.title}
      {...(props.height === undefined ? {} : { height: props.height })}
      {...(props.minHeight === undefined ? {} : { minHeight: props.minHeight })}
      {...(props.maxHeight === undefined ? {} : { maxHeight: props.maxHeight })}
      {...(props.flexGrow === undefined ? {} : { flexGrow: props.flexGrow })}
      {...(props.flexBasis === undefined ? {} : { flexBasis: props.flexBasis })}
      {...(props.bottomTitle === undefined ? {} : { bottomTitle: props.bottomTitle })}
      {...(props.onMouseDown === undefined ? {} : { onMouseDown: props.onMouseDown })}
      {...(props.onMouseDrag === undefined ? {} : { onMouseDrag: props.onMouseDrag })}
      {...(props.onMouseDrop === undefined ? {} : { onMouseDrop: props.onMouseDrop })}
    >
      {props.children}
    </box>
  )
}

export function WrappedText(props: { readonly children?: JSX.Element | undefined; readonly fg?: string | undefined }) {
  return (
    <text width="100%" height={1} truncate {...(props.fg === undefined ? {} : { fg: props.fg })}>
      {props.children}
    </text>
  )
}

export type PanelLine = {
  readonly text: string
  readonly fg?: string | undefined
}

type ScrollableLinesPanelProps = Omit<ScrollablePanelProps, 'children' | 'bottomTitle'> & {
  readonly lines: readonly PanelLine[]
  readonly scrollOffset?: number | undefined
  readonly visibleLineCount?: number | undefined
  readonly emptyText?: string | undefined
}

export function ScrollableLinesPanel(props: ScrollableLinesPanelProps) {
  const visibleLineCount = () => props.visibleLineCount ?? 8
  const lines = () => (props.lines.length > 0 ? props.lines : [{ text: props.emptyText ?? 'No content.' }])
  const window = () => lineWindow(lines(), props.scrollOffset ?? 0, visibleLineCount())

  return (
    <ScrollablePanel {...props} bottomTitle={scrollStatus(lines().length, window().offset, visibleLineCount())}>
      <box flexDirection="row" width="100%" overflow="hidden">
        <box flexDirection="column" width="100%" flexGrow={1} flexShrink={1} overflow="hidden">
          <For each={window().lines}>{line => <WrappedText fg={line.fg}>{line.text}</WrappedText>}</For>
        </box>
        <box flexDirection="column" width={1} flexShrink={0} overflow="hidden">
          <For each={scrollbarCells(lines().length, window().offset, visibleLineCount())}>
            {cell => <text height={1}>{cell}</text>}
          </For>
        </box>
      </box>
    </ScrollablePanel>
  )
}

function lineWindow(lines: readonly PanelLine[], requestedOffset: number, visibleLineCount: number) {
  const maxOffset = Math.max(0, lines.length - visibleLineCount)
  const offset = Math.min(Math.max(0, requestedOffset), maxOffset)

  return { offset, lines: lines.slice(offset, offset + visibleLineCount) }
}

function scrollStatus(total: number, offset: number, visibleLineCount: number) {
  if (total <= visibleLineCount) return undefined

  return `${offset + 1}-${Math.min(total, offset + visibleLineCount)}/${total}`
}

function scrollbarCells(total: number, offset: number, visibleLineCount: number) {
  if (total <= visibleLineCount) return Array.from({ length: visibleLineCount }, () => ' ')
  const trackLength = Math.max(1, visibleLineCount)
  const maxOffset = Math.max(1, total - visibleLineCount)
  const thumbIndex = Math.min(trackLength - 1, Math.round((offset / maxOffset) * (trackLength - 1)))

  return Array.from({ length: trackLength }, (_, index) => (index === thumbIndex ? '#' : '|'))
}
