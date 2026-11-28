#!/bin/sh
# A stand-in agent for the herdr-core contract tests.
status() { printf '\033]7501;state=%s\033\\' "$1"; }
esc=$(printf '\033')
newline='
'
stty -icanon -echo
printf '\033]2;%s\007' "$STUB_TITLE"
status idle
while :; do
  key=$(dd bs=1 count=1 2>/dev/null; echo .)
  case "${key%.}" in
    '') exit 0 ;;
    "$esc") [ "$1" = --ignore-stop ] || exit 0 ;;
    "$newline") status working; status done ;;
  esac
done
