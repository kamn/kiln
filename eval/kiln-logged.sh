#!/usr/bin/env bash
# kiln-logged.sh <subcommand> [args...]: runs the FROZEN Kiln CLI ($KILN_FROZEN/kiln/src/cli.ts, made by
# eval/freeze-compiler.sh), passes its output through unchanged, and appends one JSON line per call to
# ./attempts.jsonl:
#   {"ts","cmd","file","exit","codes":["K101",...],"passed","failed","compiler"}
# codes: every "error":"Kxxx ..." seen in the output, in order, repeats kept (warnings like K111 included).
# passed/failed: from `test`'s summary line, else null. compiler: the frozen commit (from FROZEN.json).
# The frozen copy is $KILN_FROZEN, or, for the copy of this script that freeze-compiler.sh puts in the frozen
# directory, that directory. Without one (or with a path that isn't a frozen copy) it refuses: exit 3, nothing logged.
here=$(cd "$(dirname "$0")" && pwd)
[ -z "${KILN_FROZEN:-}" ] && [ -f "$here/FROZEN.json" ] && KILN_FROZEN=$here
if [ -z "${KILN_FROZEN:-}" ] || [ ! -f "$KILN_FROZEN/kiln/src/cli.ts" ] || [ ! -f "$KILN_FROZEN/FROZEN.json" ]; then
  echo '{"error":"no frozen compiler","fix":"set KILN_FROZEN to a directory made by eval/freeze-compiler.sh"}' >&2
  exit 3
fi
CLI=$KILN_FROZEN/kiln/src/cli.ts
compiler=$(jq -r .commit "$KILN_FROZEN/FROZEN.json")
out=$(mktemp) err=$(mktemp)
trap 'rm -f "$out" "$err"' EXIT

bun run "$CLI" "$@" >"$out" 2>"$err"
code=$?
cat "$out"
cat "$err" >&2

file=""
for a in "$@"; do case "$a" in *.kiln) file="$a"; break;; esac; done
codes=$(cat "$out" "$err" | grep -oE '"error":"K[0-9]{3}' | cut -d'"' -f4 | jq -R . | jq -sc .)
summary=$(grep -E '^\{"passed":[0-9]+,"failed":[0-9]+\}$' "$out" | tail -1)
jq -nc --arg ts "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --arg cmd "${1:-}" --arg file "$file" --arg compiler "$compiler" \
  --argjson exit "$code" --argjson codes "${codes:-[]}" --argjson s "${summary:-null}" \
  '{ts:$ts, cmd:$cmd, file:$file, exit:$exit, codes:$codes, passed:($s.passed // null), failed:($s.failed // null), compiler:$compiler}' >> attempts.jsonl
exit $code
