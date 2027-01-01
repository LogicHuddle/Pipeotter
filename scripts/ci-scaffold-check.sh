#!/usr/bin/env bash
# Scaffold a fresh agent inside examples/ (so workspace node_modules resolve
# @pipeotter/*), validate it, and always remove it afterwards.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
name=ci-check-agent
trap 'rm -rf "$root/examples/$name"' EXIT

rm -rf "$root/examples/$name"
(cd "$root/examples" && node ../packages/create-agent/bin/create.mjs "$name")
node "$root/packages/cli/bin/pipeotter.mjs" validate --dir "$root/examples/$name"
