#!/bin/bash
# zz-try.sh <shard/of> <workers[:warm]>...
shard=$1; shift
grep -m1 'model name' /proc/cpuinfo; nproc; free -m | sed -n 2p
for w in "$@"; do
  n=${w%%:*}; [ "$w" = "$n" ] && rm -rf /tmp/kitman-vitest-cache
  read -r _ u1 n1 s1 i1 o1 _ < /proc/stat; t1=$(date +%s.%N)
  ( while sleep 2; do free -m | awk 'NR==2{print $3}'; done > /tmp/mem ) & m=$!
  VITEST_MAX_WORKERS=$n bun run test:vitest --shard="$shard" --reporter=default --reporter=./scripts/zz-reporter.ts > /tmp/out-$w 2>&1; code=$?
  kill $m; t2=$(date +%s.%N); read -r _ u2 n2 s2 i2 o2 _ < /proc/stat
  busy=$(((u2-u1)+(n2-n1)+(s2-s1))); all=$((busy+(i2-i1)+(o2-o1)))
  echo "TRY|$shard|$w|exit $code|$(echo "$t2 $t1" | awk '{printf "%.1f", $1-$2}') s|busy $((100*busy/all))%|cpu $((busy/100)) s|iowait $((100*(o2-o1)/all))%|peak $(sort -n /tmp/mem | tail -1) MB|$(sed -E 's/\x1b\[[0-9;]*m//g' /tmp/out-$w | grep -E 'Duration|Test Files|     Tests' | tr -s ' ' | tr '\n' ';')"
  sed -E 's/\x1b\[[0-9;]*m//g' /tmp/out-$w | grep -E '^DIAG|FAIL|Error:' | sed "s#^#W$w #"
done
