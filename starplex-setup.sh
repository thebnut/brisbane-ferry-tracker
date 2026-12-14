#!/usr/bin/env bash
# Prepares this checkout to lint, typecheck, test and build the transit monorepo.
# It checks for the Node major and the exact pnpm version that monorepo-ci.yml
# pins, runs the frozen install from the lockfile, and downloads Playwright's
# chromium only when STARPLEX_SETUP_PLAYWRIGHT=1. It reads no launcher variable:
# its only inputs are PATH, HOME, PLAYWRIGHT_BROWSERS_PATH and the opt-in
# STARPLEX_SETUP_PLAYWRIGHT. Running it again changes nothing that git tracks.
set -euo pipefail

cd -- "$(dirname -- "${BASH_SOURCE[0]}")"

fail() {
  printf 'starplex-setup: %s\n' "$*" >&2
  exit 1
}

[[ -f pnpm-workspace.yaml && -f pnpm-lock.yaml ]] \
  || fail "no pnpm-workspace.yaml and pnpm-lock.yaml in $PWD; this script belongs at the repo root."

NODE_MAJOR=22
PNPM_VERSION=12.14.0
PLAYWRIGHT_VERSION=1.64.1

command -v node >/dev/null 2>&1 \
  || fail "node is not on PATH. Put Node ${NODE_MAJOR} first on PATH, for example \$HOME/.local/share/node22/bin."
node_major="$(node -p 'process.versions.node.split(".")[0]')" \
  || fail "could not read the version of the node on PATH."
[[ "$node_major" == "$NODE_MAJOR" ]] \
  || fail "node $(node -v) is on PATH. This repo needs Node ${NODE_MAJOR}.x, for example \$HOME/.local/share/node22/bin."

command -v pnpm >/dev/null 2>&1 \
  || fail "pnpm is not on PATH. This repo needs pnpm ${PNPM_VERSION} exactly."
pnpm_version="$(pnpm --version)" \
  || fail "could not read the version of the pnpm on PATH."
[[ "$pnpm_version" == "$PNPM_VERSION" ]] \
  || fail "pnpm ${pnpm_version} is on PATH. This repo needs exactly pnpm ${PNPM_VERSION}."

# updateNotifier=false stops pnpm's daily check of the registry for a newer pnpm,
# a network call that is not part of the package install. It applies to this
# command only. --frozen-lockfile fails rather than rewrite pnpm-lock.yaml.
pnpm install --frozen-lockfile --config.updateNotifier=false

if [[ "${STARPLEX_SETUP_PLAYWRIGHT:-}" == "1" ]]; then
  # apps/ferry's @playwright/test is the one used. The version check below fails
  # if the copy it links is not the pinned version, so a global Playwright is never used.
  playwright="$PWD/apps/ferry/node_modules/.bin/playwright"
  [[ -x "$playwright" ]] \
    || fail "apps/ferry has no local Playwright. pnpm install did not link @playwright/test."
  playwright_version="$("$playwright" --version)"
  [[ "$playwright_version" == "Version ${PLAYWRIGHT_VERSION}" ]] \
    || fail "apps/ferry links ${playwright_version}. This repo needs Playwright ${PLAYWRIGHT_VERSION}."
  PLAYWRIGHT_BROWSERS_PATH="${PLAYWRIGHT_BROWSERS_PATH:-$HOME/.cache/ms-playwright}" \
    "$playwright" install chromium
fi

echo "starplex-setup: ready"
