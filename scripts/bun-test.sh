#!/bin/sh
# bun test with its args; under a Kitman check it also writes "$1-junit.xml" there for Kitman to read.
# A test that runs real processes passes bun's 5 s limit on a host that verifies several Builds at once.
name=$1
shift

budget="${VITEST_MAX_WORKERS:-${GOMAXPROCS:-}}"

case "$budget" in
  ''|0*|*[!0-9]*) max_concurrency='' ;;
  *) max_concurrency="--max-concurrency=$budget" ;;
esac

if [ -n "$max_concurrency" ]; then
  set -- "$max_concurrency" "$@"
fi

if [ -n "$KITMAN_RUN_FILES_DIR" ]; then
  exec bun test --timeout=60000 --reporter=junit --reporter-outfile="$KITMAN_RUN_FILES_DIR/$name-junit.xml" "$@"
fi

exec bun test --timeout=60000 "$@"
