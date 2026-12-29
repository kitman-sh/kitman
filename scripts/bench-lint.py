# Throwaway: times layouts of lint:code's shards. Never merge.
import json, os, resource, subprocess, sys, threading, time
W = ['apps/web', 'apps/site', 'apps/mcp']
def rest(*own): return ['apps', 'kits', 'packages', 'scripts', 'vitest.config.ts', *[f'--ignore-pattern={d}' for d in own]]
SEP = ['apps/api', 'packages/agent-runtime', 'packages/application', 'packages/tasks', 'apps/cli', 'apps/worker']
three = [['apps/api', 'packages/agent-runtime'], ['packages/application', 'packages/tasks', 'apps/cli', 'apps/worker'], rest(*SEP)]
four = [['packages/agent-runtime'], ['packages/application', 'packages/tasks'], ['apps/api', 'apps/cli', 'apps/worker'], rest(*SEP)]
six = [['packages/application'], ['apps/api'], ['packages/agent-runtime'], ['packages/tasks', 'apps/cli', 'apps/worker'], W, rest(*SEP, *W)]
order = [six[0], six[1], six[5], six[3], six[4], six[2]]
eight = [['packages/application'], ['apps/api'], rest(*SEP, *W, 'kits', 'packages/core', 'packages/sdk'), ['apps/cli', 'apps/worker'], ['packages/core', 'packages/sdk'], W, ['packages/agent-runtime'], ['packages/tasks', 'kits']]
LAYOUTS = [('three 1x5 (today)', three, 1, 5), ('six longest first 2x2', order, 2, 2), ('eight 2x2', eight, 2, 2), ('six longest first 2x2, oxlint 1', order, 2, 2, 1), ('six longest first 2x1', order, 2, 1)]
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
    cpu = after.ru_utime + after.ru_stime - before.ru_utime - before.ru_stime
    print(f'BENCH {name}: {wall:.1f} s wall, {cpu:.1f} CPU s, {peak[0] / 1e6:.2f} GB peak, exit {sorted(set(codes))}, {times}', flush=True)
print('BENCH cores', os.cpu_count(), flush=True)
def is_js(rule): return rule.split('/')[0] in ('anti-slop', 'anti-slop-effect', 'kitman')
def variant(path, keep, preset=True):
    c = json.load(open('.oxlintrc.json'))
    for part in [c, *c.get('overrides', [])]:
        if 'rules' in part: part['rules'] = {k: v for k, v in part['rules'].items() if keep(k)}
    if not any(is_js(k) for part in [c, *c.get('overrides', [])] for k in part.get('rules', {})): c['jsPlugins'] = []
    if not preset: c.pop('extends')
    json.dump(c, open(path, 'w'))
variant('.bench-nojs.json', lambda k: not is_js(k))
variant('.bench-noeffect.json', lambda k: not k.startswith('effecttsgo/'), preset=False)
variant('.bench-neither.json', lambda k: not is_js(k) and not k.startswith('effecttsgo/'), preset=False)
one = [['packages/application']]
for r in range(3):
    for l in LAYOUTS: run(*l)
    for c in ('.oxlintrc.json', '.bench-nojs.json', '.bench-noeffect.json', '.bench-neither.json'): run('application 1x2 ' + c, one, 1, 2, None, c)
effect = [k for k, v in json.load(open('node_modules/@effect/tsgo/oxlint-presets/strict.json'))['rules'].items() if k.startswith('effecttsgo/')]
for part in range(8):
    dropped = set(effect[part::8]); c = json.load(open('.oxlintrc.json')); c['rules'].update({k: 'off' for k in dropped}); json.dump(c, open('.bench-part.json', 'w'))
    run(f'application 1x2 without part {part}', one, 1, 2, None, '.bench-part.json'); print('BENCH part', part, sorted(dropped), flush=True)
sys.exit(1)
