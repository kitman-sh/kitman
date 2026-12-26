import { loopGroupsOf, trickOf, type LoopGroup } from '#shared/loops'

/** Every shipped Loop, read from the guides, which are made from the Loops. Prerendering puts it in the Kits page. */
export default defineEventHandler(async (): Promise<readonly LoopGroup[]> => {
  const index = await readGuide('loops')

  if (index === undefined) throw createError({ statusCode: 404, statusMessage: 'No such page' })

  return await Promise.all(
    loopGroupsOf(index.markdown).map(async group => ({
      ...group,
      loops: await Promise.all(
        group.loops.map(async loop => {
          const guide = await readGuide(`loops/${loop.id}`)

          return { ...loop, trick: guide === undefined ? undefined : trickOf(guide.markdown) }
        })
      )
    }))
  )
})
