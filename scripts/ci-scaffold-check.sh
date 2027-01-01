#!/usr/bin/env bash
# Scaffold a fresh project and a fresh agent inside examples/ (so workspace
# node_modules resolve @pipeotter/*), validate them, and always remove them afterwards.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
project=ci-check-project
agent=ci-check-agent
trap 'rm -rf "$root/examples/$project" "$root/examples/$agent"' EXIT

# create_and_validate <name> [create option]
create_and_validate() {
  rm -rf "$root/examples/$1"
  (cd "$root/examples" && node ../packages/create-agent/bin/create.mjs "$@")
  node "$root/packages/cli/bin/pipeotter.mjs" validate --dir "$root/examples/$1"
}

create_and_validate "$project"
test -d "$root/examples/$project/pipelines"
create_and_validate "$agent" --agent
test -f "$root/examples/$agent/AGENT.md"
