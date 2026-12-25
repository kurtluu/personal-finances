#!/usr/bin/env bash
set -euo pipefail

if ! command -v node >/dev/null 2>&1; then
  printf '%s\n' 'Install the LTS version of Node.js from https://nodejs.org, then open a new terminal and run setup again.' >&2
  exit 1
fi

cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
exec node scripts/setup.mjs
