import type { TaskAsset } from '@kitman/core'
import { ScrollableLinesPanel } from './scrollable-panel'

type AssetListProps = {
  readonly assets: readonly TaskAsset[]
  readonly focused?: boolean | undefined
  readonly flexGrow?: number | undefined
  readonly flexShrink?: number | undefined
  readonly minHeight?: number | `${number}%` | undefined
  readonly scrollOffset?: number | undefined
  readonly visibleLineCount?: number | undefined
}

export function AssetList(props: AssetListProps) {
  return (
    <ScrollableLinesPanel
      title="Assets"
      focused={props.focused}
      flexGrow={props.flexGrow}
      flexShrink={props.flexShrink}
      minHeight={props.minHeight}
      lines={props.assets.map(asset => ({ text: assetLine(asset) }))}
      scrollOffset={props.scrollOffset}
      visibleLineCount={props.visibleLineCount ?? 4}
      emptyText="No Task assets."
    />
  )
}

function assetLine(asset: TaskAsset) {
  const session = asset.sessionId === undefined ? 'no-session' : `session:${asset.sessionId}`
  const deleted = asset.deletedAt === undefined ? '' : ` | deleted:${compactTimestamp(asset.deletedAt)}`
  const description = asset.description === undefined ? '' : ` | ${compactText(asset.description, 48)}`

  return `${asset.status.padEnd(9)} | ${asset.filename} | ${asset.contentType} | ${formatBytes(asset.byteSize)} | ${session} | ${asset.createdByActorType}:${asset.createdByActorId} | sha ${asset.checksumSha256.slice(0, 12)} | ${compactTimestamp(asset.createdAt)}${deleted}${description}`
}

function formatBytes(bytes: number) {
  if (bytes < 1_024) return `${bytes} B`

  if (bytes < 1_024 * 1_024) return `${Math.round(bytes / 1_024)} KB`

  return `${Math.round(bytes / 1_024 / 1_024)} MB`
}

function compactTimestamp(value: string) {
  return value.slice(0, 16).replace('T', ' ')
}

function compactText(value: string, maxLength: number) {
  return value.length <= maxLength ? value : `${value.slice(0, maxLength - 3)}...`
}
