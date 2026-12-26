#!/bin/sh
# bun test with its args; under a Kitman check it also writes "$1-junit.xml" there for Kitman to read.
# A test that runs real processes passes bun's 5 s limit on a host that verifies several Builds at once.
name=$1
shift

if [ -n "$KITMAN_RUN_FILES_DIR" ]; then
  exec bun test --timeout=60000 --reporter=junit --reporter-outfile="$KITMAN_RUN_FILES_DIR/$name-junit.xml" "$@"
fi

exec bun test --timeout=60000 "$@"
