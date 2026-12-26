import { type CommandExit, type CommandSpec, cutOff } from './engine'

/** Where a command's files are. `/var/tmp` is on the Environment's disk, and any user may write there. */
const commandDirectory = (id: string) => `/var/tmp/kitman-${id}`

/** Prints what tells the process $1 from any later one with its number: when it started, and in which boot. */
const processIdentity = `identity() {
  echo "$1 $(cut -d' ' -f22 "/proc/$1/stat" 2>/dev/null) $(cat /proc/sys/kernel/random/boot_id)"
}`

/**
 * Runs the command after its directory and working directory, and keeps in the directory its output and, once it has
 * ended, its exit code and how long its output was then. The traps keep it alive through a signal to its whole group; the
 * command does not inherit them, as it would an ignored signal. Only the first wrapper of a command runs it.
 */
const wrapper = `${processIdentity}
d=$1 w=$2
shift 2
mkdir "$d/started" 2>/dev/null || exit 0
trap : HUP INT QUIT TERM USR1 USR2
: >"$d/output"
identity $$ >"$d/id.new" && mv "$d/id.new" "$d/id"
( cd -- "$w" && exec "$@" ) >>"$d/output" 2>&1 </dev/null
s=$?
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
  [ "$i" -le 100 ] || { echo 'the command did not start within 10 seconds' >&2; exit 1; }
  sleep 0.1
done`

const blockBytes = 64 * 1024

/** One read is at most this many blocks: the Engine refuses an answer over 11 MiB, and holds its output twice. */
const blocksPerRead = 16

/**
 * Prints a command's output from an offset, and on stderr whether it has ended and how long its output is. A command
 * that has not is looked for once more after its wrapper is found gone, as it may have ended in between. A VM that was
 * cut off can lose any of the files, or their content, so a command without them was cut off with it.
 */
const read = `${processIdentity}
d=$1 o=$2
[ -e "$d/output" ] || { echo 'killed 0' >&2; exit 0; }
s=
if [ ! -s "$d/exit" ]; then
  id=$(cat "$d/id")
  if [ "$(identity "\${id%% *}")" = "$id" ]; then
    s=running
  elif [ ! -s "$d/exit" ]; then
    s=killed
  fi
fi
if [ -n "$s" ]; then echo "$s $(wc -c <"$d/output")" >&2; else cat "$d/exit" >&2; fi
dd if="$d/output" bs=${blockBytes} skip=$((o / ${blockBytes})) count=${blocksPerRead} 2>/dev/null | tail -c +$((o % ${blockBytes} + 1))`

/** What to execute in an Environment to start `spec` as command `id`. Executing it again changes nothing. */
export const startCommand = (id: string, spec: CommandSpec) => ({
  command: ['sh', '-c', start, 'kitman', wrapper, commandDirectory(id), spec.cwd ?? '.', ...spec.command],
  env: spec.env ?? {}
})

/** What to execute in an Environment to read command `id`'s output from byte `from`. */
export const readCommand = (id: string, from: number) => ({
  command: ['sh', '-c', read, 'kitman', commandDirectory(id), String(from)],
  env: {}
})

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
  const found = /^(running|killed|\d+) +(\d+)$/u.exec(said.trim())

  if (found === null) return undefined

  const [, ended, size] = found

  if (ended === 'running') return { size: Number(size) }

  return { size: Number(size), exit: ended === 'killed' ? cutOff : commandExit(Number(ended)) }
}
