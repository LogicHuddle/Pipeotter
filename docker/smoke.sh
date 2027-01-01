#!/usr/bin/env bash
# Container smoke test for pipeotter-base:dev and the hello-agent image.
set -euo pipefail

trap 'docker rm -f pipeotter-smoke >/dev/null 2>&1 || true' EXIT

root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"

image="hello-agent:smoke"

docker build -f docker/Dockerfile.base -t pipeotter-base:dev .
docker build -t "$image" examples/hello-agent

docker run -d --name pipeotter-smoke \
  -p 3999:3000 \
  -e PIPEOTTER_HOST=0.0.0.0 \
  -e PIPEOTTER_MOCK_BRAIN=/agent/test/mock-script.json \
  "$image"

deadline=$((SECONDS + 30))
agent_json=""
until agent_json="$(curl -fsS localhost:3999/api/agent)"; do
  if (( SECONDS >= deadline )); then
    echo "timed out waiting for /api/agent" >&2
    docker logs pipeotter-smoke >&2 || true
    exit 1
  fi
  sleep 1
done

python3 - "$agent_json" <<'PY'
import json, sys
body = json.loads(sys.argv[1])
if body.get("name") != "hello-agent":
    sys.stderr.write(f'expected "name":"hello-agent", got {body.get("name")!r}\n')
    sys.exit(1)
PY

request="$(curl -fsS -X POST localhost:3999/api/requests \
  -H 'content-type: application/json' \
  -d '{"text":"Please greet Asha"}')"
run_id="$(python3 -c 'import json,sys; print(json.loads(sys.argv[1])["runId"])' "$request")"

deadline=$((SECONDS + 30))
while (( SECONDS < deadline )); do
  run="$(curl -fsS "localhost:3999/api/runs/${run_id}")"
  status="$(python3 -c 'import json,sys; print(json.loads(sys.argv[1])["status"])' "$run")"
  if [[ "$status" == "done" ]]; then
    echo "smoke ok"
    exit 0
  fi
  if [[ "$status" == "failed" || "$status" == "paused" ]]; then
    echo "run ${run_id} ${status}: ${run}" >&2
    exit 1
  fi
  sleep 1
done

echo "timed out waiting for run ${run_id} to finish" >&2
docker logs pipeotter-smoke >&2 || true
exit 1
