#!/usr/bin/env bash
# Usage: bench/suffix-features.sh <suffix> < features.txt
# Appends <suffix> to each feature name on the first line, `Features: a, b`, as feature scenario sets are suffixed; other lines pass through.
set -euo pipefail
awk -v suffix="${1-}" '
  NR == 1 && /^Features:/ {
    sub(/^Features:[ \t]*/, "")
    count = split($0, names, /[ \t]*,[ \t]*/)
    line = "Features: "
    for (i = 1; i <= count; i++) {
      gsub(/[ \t\r]+$/, "", names[i])
      if (names[i] != "") line = line (listed++ ? ", " : "") names[i] suffix
    }
    print line
    next
  }
  { print }'
