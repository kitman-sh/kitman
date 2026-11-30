import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import { type ChildProcess, ChildProcessSpawner } from 'effect/process'

/**
 * Counts the real work an effect has running, which a test clock must not move under: its file calls, and its processes
 * until their scopes close. A process `hangs` accepts is not counted.
 */
export const makeRealWork = (hangs: (command: ChildProcess.Command) => boolean = () => false) => {
  let running = 0
  let spawned = 0

  const begin = Effect.sync(() => {
    running += 1
  })

  const end = Effect.sync(() => {
    running -= 1
  })

  const counted =
    <Args extends readonly unknown[], A, E, R>(call: (...args: Args) => Effect.Effect<A, E, R>) =>
    (...args: Args) =>
      Effect.acquireUseRelease(
        begin,
        () => call(...args),
        () => end
      )

  const files = (fs: FileSystem.FileSystem): FileSystem.FileSystem => ({
    ...fs,
    access: counted(fs.access),
    chmod: counted(fs.chmod),
    chown: counted(fs.chown),
    copy: counted(fs.copy),
    copyFile: counted(fs.copyFile),
    exists: counted(fs.exists),
    glob: counted(fs.glob),
    link: counted(fs.link),
    lstat: counted(fs.lstat),
    makeDirectory: counted(fs.makeDirectory),
    makeTempDirectory: counted(fs.makeTempDirectory),
    makeTempDirectoryScoped: counted(fs.makeTempDirectoryScoped),
    makeTempFile: counted(fs.makeTempFile),
    makeTempFileScoped: counted(fs.makeTempFileScoped),
    open: counted(fs.open),
    readDirectory: counted(fs.readDirectory),
    readDirectoryEntries: counted(fs.readDirectoryEntries),
    readFile: counted(fs.readFile),
    readFileString: counted(fs.readFileString),
    readLink: counted(fs.readLink),
    realPath: counted(fs.realPath),
    remove: counted(fs.remove),
    rename: counted(fs.rename),
    stat: counted(fs.stat),
    symlink: counted(fs.symlink),
    truncate: counted(fs.truncate),
    utimes: counted(fs.utimes),
    writeFile: counted(fs.writeFile),
    writeFileString: counted(fs.writeFileString)
  })

  const processes = (spawner: ChildProcessSpawner.ChildProcessSpawner['Service']) =>
    ChildProcessSpawner.make(command =>
      Effect.suspend(() => {
        spawned += 1

        return hangs(command)
          ? spawner.spawn(command)
          : Effect.andThen(
              Effect.acquireRelease(begin, () => end),
              spawner.spawn(command)
            )
      })
    )

  return {
    running: () => running,
    spawned: () => spawned,
    /** Counts `work` until it settles. */
    during: <A>(work: Promise<A>) => {
      running += 1

      return work.finally(() => {
        running -= 1
      })
    },
    /** Counts the file calls and processes of `effect`. */
    of: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.updateService(FileSystem.FileSystem, files),
        Effect.updateService(ChildProcessSpawner.ChildProcessSpawner, processes)
      )
  }
}
