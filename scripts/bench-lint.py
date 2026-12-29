# Throwaway: times layouts of lint:code's shards. Never merge.
import json, os, resource, subprocess, sys, threading, time
W = ['apps/web', 'apps/site', 'apps/mcp']
def rest(*own): return ['apps', 'kits', 'packages', 'scripts', 'vitest.config.ts', *[f'--ignore-pattern={d}' for d in own]]
SEP = ['apps/api', 'packages/agent-runtime', 'packages/application', 'packages/tasks', 'apps/cli', 'apps/worker']
three = [['apps/api', 'packages/agent-runtime'], ['packages/application', 'packages/tasks', 'apps/cli', 'apps/worker'], rest(*SEP)]
four = [['packages/agent-runtime'], ['packages/application', 'packages/tasks'], ['apps/api', 'apps/cli', 'apps/worker'], rest(*SEP)]
six = [['packages/application'], ['apps/api'], ['packages/agent-runtime'], ['packages/tasks', 'apps/cli', 'apps/worker'], W, rest(*SEP, *W)]
order = [six[0], six[1], six[5], six[3], six[4], six[2]]
CORE = ['packages/core', 'packages/sdk']
seven = [rest(*SEP, *W, *CORE), six[1], six[0], six[3], CORE, W, six[2]]
eight = [rest(*SEP, *W, *CORE, 'kits'), six[1], six[0], ['packages/tasks', 'kits'], CORE, W, ['apps/cli', 'apps/worker'], six[2]]
LAYOUTS = [('three 1x5 (today)', three, 1, 5), ('six 2x2', order, 2, 2), ('six 2x1', order, 2, 1), ('six 3x1', order, 3, 1), ('seven 3x1', seven, 3, 1), ('eight 3x1', eight, 3, 1)]
def tree(root):
    out = [root]
    for pid in out:
        try:
            for t in os.listdir(f'/proc/{pid}/task'): out += [int(c) for c in open(f'/proc/{pid}/task/{t}/children').read().split()]
        except OSError: pass
    return out[1:]
def run(name, shards, conc, threads, own=None, config='.oxlintrc.json'):
    env = dict(os.environ, GOMAXPROCS=str(threads), RAYON_NUM_THREADS=str(threads))
    queue, times, codes, peak, done = list(shards), [], [], [0], [False]
    def work():
        while queue:
            shard = queue.pop(0); t = time.time()
            p = subprocess.run(['node_modules/.bin/effect-tsgo', '--tsrs-lint', 'oxlint', '--type-aware', *shard, '--report-unused-disable-directives', '--format=agent', f'--threads={own or threads}', '-c', config], env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
            times.append((shard[0], round(time.time() - t, 1))); codes.append(p.returncode)
    def memory():
        while not done[0]:
            total = 0
            for pid in tree(os.getpid()):
                try: total += int(next(l for l in open(f'/proc/{pid}/smaps_rollup') if l.startswith('Pss:')).split()[1])
                except (OSError, StopIteration): pass
            peak[0] = max(peak[0], total); time.sleep(0.5)
    before = resource.getrusage(resource.RUSAGE_CHILDREN); m = threading.Thread(target=memory); m.start(); start = time.time()
    ws = [threading.Thread(target=work) for _ in range(conc)]
    [w.start() for w in ws]; [w.join() for w in ws]
    wall = time.time() - start; done[0] = True; m.join(); after = resource.getrusage(resource.RUSAGE_CHILDREN)
    cpu = after.ru_utime + after.ru_stime - before.ru_utime - before.ru_stime  # burners are reaped between rounds only
    print(f'BENCH {name}: {wall:.1f} s wall, {cpu:.1f} CPU s, {peak[0] / 1e6:.2f} GB peak, exit {sorted(set(codes))}, {times}', flush=True)
print('BENCH cores', os.cpu_count(), flush=True)
for busy in (0, 0, 0, 6, 6):
    burners = [subprocess.Popen(['sh', '-c', 'while :; do :; done']) for _ in range(busy)]
    for name, *rest_ in LAYOUTS: run(f'{"busy" if busy else "calm"} {name}', *rest_)
    for b in burners: b.kill(); b.wait()
sys.exit(1)
