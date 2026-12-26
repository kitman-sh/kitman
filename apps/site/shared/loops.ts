export type ShippedLoop = {
  readonly id: string
  readonly title: string
  readonly says: string
  /** Kitman's word for it, where there is one. */
  readonly trick: string | undefined
}

export type LoopGroup = { readonly title: string; readonly loops: readonly ShippedLoop[] }

const card = /^- \[(?<title>[^\]]+)\]\(\/docs\/loops\/(?<id>[\w-]+)\) (?<says>.+)$/u

/** The guide that lists every Loop, as data. */
export const loopGroupsOf = (guide: string): readonly LoopGroup[] =>
  guide
    .split(/^## /mu)
    .slice(1)
    .map(section => {
      const [title = '', ...lines] = section.split('\n')

      return {
        title: title.trim(),
        loops: lines.flatMap(line => {
          const found = card.exec(line)?.groups

          return found === undefined
            ? []
            : [{ id: found.id ?? '', title: found.title ?? '', says: found.says ?? '', trick: undefined }]
        })
      }
    })

/** Kitman's word for the Loop a guide is about. */
export const trickOf = (guide: string) => /^trick: (?<trick>.+)$/mu.exec(guide)?.groups?.trick
