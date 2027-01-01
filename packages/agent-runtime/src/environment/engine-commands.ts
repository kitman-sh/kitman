import { type CommandExit, type CommandSpec, cutOff, type NotedCommand } from './engine'

/** Where a command's files are. `/var/tmp` is on the Environment's disk, and any user may write there. */
const commandDirectory = (id: string) => `/var/tmp/kitman-${id}`

/** Lists the commands that have a note, in the order they started: each one's directory, then its note. */
const notedCommands = '/var/tmp/kitman-noted'

/** The seconds since the VM booted: unlike its clock, nothing sets them. */
const uptime = `uptime() { cut -d' ' -f1 /proc/uptime; }`

/** Prints what tells the process $1 from any later one with its number: when it started, and in which boot. */
const processIdentity = `identity() {
  echo "$1 $(cut -d' ' -f22 "/proc/$1/stat" 2>/dev/null) $(cat /proc/sys/kernel/random/boot_id)"
}`

/**
 * `kernel_log` prints the kernel's log, also in an image without `dmesg`. `ran_out_of_memory` prints the last process
 * the kernel ended because the whole VM had no memory left, and `memory_mark` marks what ended a command of directory $1
 * that failed when that is another than as it began. The kernel words a kill at a container's own limit differently.
 */
export const outOfMemory = `kernel_log() { dmesg || dd if=/dev/kmsg iflag=nonblock bs=8192; }
ran_out_of_memory() { { kernel_log | grep 'Out of memory: Killed process' | tail -n 1; } 2>/dev/null; }
memory_mark() {
  [ -e "$1/memory" ] || return 0
  last=$(ran_out_of_memory)
  [ -z "$last" ] || [ "$last" = "$(cat "$1/memory")" ] || echo ':out_of_memory'
}`

/**
 * Runs the command after its directory, its note and its working directory. It keeps in the directory when it began, its
 * output and, once it has ended, when that was, its exit code and how long its output was then. The traps keep it alive
 * through a signal to its whole group; the command does not inherit them, as it would an ignored signal. The programs
 * that note the command's end must inherit that, or such a signal ends them. Only the first wrapper of a command runs it.
 */
const wrapper = `${processIdentity}
${uptime}
${outOfMemory}
d=$1 note=$2 w=$3
shift 3
mkdir "$d/started" 2>/dev/null || exit 0
trap : HUP INT QUIT TERM USR1 USR2
: >"$d/output"
ran_out_of_memory >"$d/memory"
uptime >"$d/began"
[ -z "$note" ] || echo "$d $note" >>${notedCommands}
identity $$ >"$d/id.new" && mv "$d/id.new" "$d/id"
( cd -- "$w" && exec "$@" ) >>"$d/output" 2>&1 </dev/null
s=$?
trap '' HUP INT QUIT TERM USR1 USR2
uptime >"$d/ended"
[ "$s" = 0 ] || s=$s$(memory_mark "$d")
echo "$s $(wc -c <"$d/output")" >"$d/exit.new" && mv "$d/exit.new" "$d/exit"`

/**
 * Starts the wrapper, its first argument, and returns once it runs. It has a session of its own but in an image without
 * `setsid`, where it must still run for Kitman to find all the image lacks.
 */
const start = `wrapper=$1 d=$2
shift
session=setsid
command -v setsid >/dev/null || session=
mkdir -p -m 700 "$d" || exit 1
$session sh -c "$wrapper" kitman "$@" </dev/null >/dev/null 2>&1 &
i=0
until [ -e "$d/id" ]; do
  i=$((i + 1))
  [ "$i" -le 500 ] || { echo 'the command did not start within 10 seconds' >&2; exit 1; }
  sleep 0.02
done`

const blockBytes = 64 * 1024

/** One read is at most this many blocks: the Engine refuses an answer over 11 MiB, and holds its output twice. */
const blocksPerRead = 64

/**
 * Prints whether the command of directory $1 has ended and how long its output is. A command that has not is looked for
 * once more after its wrapper is found gone, as it may have ended in between. A VM that was cut off can lose any of the
 * files, or their content, so a command without them was cut off with it.
 */
const progress = `${processIdentity}
${outOfMemory}
progress() {
  [ -e "$1/output" ] || { echo 'killed 0'; return; }
  s=
  if [ ! -s "$1/exit" ]; then
    id=$(cat "$1/id")
    if [ "$(identity "\${id%% *}")" = "$id" ]; then
      s=running
    elif [ ! -s "$1/exit" ]; then
      s=killed$(memory_mark "$1")
    fi
  fi
  if [ -n "$s" ]; then echo "$s $(wc -c <"$1/output")"; else cat "$1/exit"; fi
}`

/** Prints a command's output from an offset, and its progress on stderr. */
export const readCommandScript = `${progress}
d=$1 o=$2
progress "$d" >&2
[ -e "$d/output" ] || exit 0
dd if="$d/output" bs=${blockBytes} skip=$((o / ${blockBytes})) count=${blocksPerRead} 2>/dev/null | tail -c +$((o % ${blockBytes} + 1))`

/** What to execute in an Environment to start `spec` as command `id`. Executing it again changes nothing. */
export const startCommand = (id: string, spec: CommandSpec) => ({
  command: [
    'sh',
    '-c',
    start,
    'kitman',
    wrapper,
    commandDirectory(id),
    encodeURIComponent(spec.note ?? ''),
    spec.cwd ?? '.',
    ...spec.command
  ],
  env: spec.env ?? {},
  ...(spec.user === undefined ? undefined : { user: spec.user })
})

/** What to execute in an Environment to read command `id`'s output from byte `from`. */
export const readCommand = (id: string, from: number, user?: string) => ({
  command: ['sh', '-c', readCommandScript, 'kitman', commandDirectory(id), String(from)],
  env: {},
  ...(user === undefined ? undefined : { user })
})

/** Prints, for each command with a note, its id, note, progress, and when it began and ended, or else the time now. */
const list = `${progress}
${uptime}
[ -e ${notedCommands} ] || exit 0
while read -r d note; do
  p=$(progress "$d")
  echo "\${d##*/kitman-} $note $p $(cat "$d/began") $(cat "$d/ended" 2>/dev/null || uptime)"
done <${notedCommands}`

/** What to execute in an Environment to list the commands that have a note. */
export const listCommands = { command: ['sh', '-c', list], env: {} } as const

/** Has `listCommands` print none of the commands started so far. */
export const forgetNotes = `rm -f ${notedCommands}`

/** Linux's signals, from 1, by the numbers they have on every machine an Environment runs on. */
const signals = [
  'SIGHUP',
  'SIGINT',
  'SIGQUIT',
  'SIGILL',
  'SIGTRAP',
  'SIGABRT',
  'SIGBUS',
  'SIGFPE',
  'SIGKILL',
  'SIGUSR1',
  'SIGSEGV',
  'SIGUSR2',
  'SIGPIPE',
  'SIGALRM',
  'SIGTERM',
  'SIGSTKFLT',
  'SIGCHLD',
  'SIGCONT',
  'SIGSTOP',
  'SIGTSTP',
  'SIGTTIN',
  'SIGTTOU',
  'SIGURG',
  'SIGXCPU',
  'SIGXFSZ',
  'SIGVTALRM',
  'SIGPROF',
  'SIGWINCH',
  'SIGIO',
  'SIGPWR',
  'SIGSYS'
]

const commandExit = (exitCode: number): CommandExit => {
  const signal = signals[exitCode - 129]

  return signal === undefined ? { exitCode } : { exitCode, signal }
}

/**
 * What `readCommand` says of its command: how it exited, unless it still runs, and how long its output is. Only SIGKILL,
 * or the end of the VM, ends a wrapper before it has written its command's exit code.
 */
export const commandProgress = (said: string) => {
  const found = /^(running|killed|\d+)(:out_of_memory)? +(\d+)$/u.exec(said.trim())

  if (found === null) return undefined

  const [, ended, ranOut, size] = found

  if (ended === 'running') return { size: Number(size) }

  const exit = ended === 'killed' ? cutOff : commandExit(Number(ended))

  return { size: Number(size), exit: ranOut === undefined ? exit : { ...exit, outOfMemory: true as const } }
}

/** The commands `listCommands` printed; undefined when it makes no sense. */
export const listedCommands = (environment: string, said: string): readonly NotedCommand[] | undefined => {
  const commands: NotedCommand[] = []

  for (const line of said.split('\n').filter(Boolean)) {
    const [id = '', note = '', ended = '', size = '', began = '', until = ''] = line.split(' ')
    const progress = commandProgress(`${ended} ${size}`)
    const ranMillis = Math.round((Number(until) - Number(began)) * 1000)

    if (progress === undefined || until === '' || !(ranMillis >= 0)) return undefined

    commands.push({
      command: { environment, id },
      note: decodeURIComponent(note),
      ranMillis,
      ...(progress.exit === undefined ? undefined : { exit: progress.exit })
    })
  }

  return commands
}
