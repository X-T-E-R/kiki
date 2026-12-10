#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
PACKAGE_DIR="$(cd -- "${SCRIPT_DIR}/.." && pwd)"
REPO_ROOT="$(cd -- "${PACKAGE_DIR}/../.." && pwd)"

workspace_slug="$(
  basename -- "${REPO_ROOT}" \
    | tr '[:upper:]' '[:lower:]' \
    | tr -cs 'a-z0-9_.-' '-' \
    | sed -e 's/^[^a-z0-9]*//' -e 's/[^a-z0-9]*$//' \
    | cut -c1-48
)"
if [[ -z "${workspace_slug}" ]]; then
  workspace_slug="workspace"
fi
workspace_hash="$(printf '%s' "${REPO_ROOT}" | cksum | awk '{print $1}')"
RUN_ID="${KIKI_SERVER_E2E_RUN_ID:-${workspace_slug}-${workspace_hash}}"

BASE_IMAGE="${KIKI_SERVER_E2E_BASE_IMAGE:-kimi-server:dev}"
IMAGE="${KIKI_SERVER_E2E_IMAGE:-kimi-server-e2e:${RUN_ID}}"
CONTAINER="${KIKI_SERVER_E2E_CONTAINER:-kimi-server-e2e-${RUN_ID}}"
STATE_ROOT="${KIKI_SERVER_E2E_STATE_ROOT:-${HOME}/.kimi-code-server-dev}"
PORT="${KIKI_SERVER_E2E_PORT:-58627}"

KIKI_HOME_HOST="${KIKI_SERVER_E2E_KIKI_HOME_HOST:-${STATE_ROOT}/docker-e2e/${RUN_ID}/kimi-code-home}"
KIKI_HOME_CONTAINER="/data/docker-e2e/kimi-code-home"
SEED_HOME_HOST="${KIKI_SERVER_E2E_SEED_KIKI_HOME_HOST:-}"

if [[ -n "${KIKI_SERVER_E2E_REPORT_DIR_HOST:-}" ]]; then
  REPORT_DIR_HOST="${KIKI_SERVER_E2E_REPORT_DIR_HOST}"
  REPORT_ROOT_HOST="$(dirname -- "${REPORT_DIR_HOST}")"
  REPORT_DIR_NAME="$(basename -- "${REPORT_DIR_HOST}")"
else
  REPORT_ROOT_HOST="${KIKI_SERVER_E2E_REPORT_ROOT_HOST:-${STATE_ROOT}/server-e2e-reports/docker/${RUN_ID}}"
  REPORT_DIR_NAME="latest"
  REPORT_DIR_HOST="${REPORT_ROOT_HOST}/${REPORT_DIR_NAME}"
fi
REPORT_ROOT_CONTAINER="/data/server-e2e-reports/docker"
REPORT_DIR_CONTAINER="${REPORT_ROOT_CONTAINER}/${REPORT_DIR_NAME}"
TMPDIR_CONTAINER="/data/docker-e2e/tmp"

PNPM_STORE_HOST="${STATE_ROOT}/docker-e2e/${RUN_ID}/nm/root/.pnpm-store"
mkdir -p "${KIKI_HOME_HOST}" "${REPORT_DIR_HOST}" "${PNPM_STORE_HOST}"

# Only seed provider settings from an explicitly supplied test fixture home.
if [[ -n "${SEED_HOME_HOST}" && -f "${SEED_HOME_HOST}/config.toml" && ! -f "${KIKI_HOME_HOST}/config.toml" ]]; then
  cp "${SEED_HOME_HOST}/config.toml" "${KIKI_HOME_HOST}/config.toml"
fi
if [[ -n "${SEED_HOME_HOST}" && -d "${SEED_HOME_HOST}/credentials" && ! -d "${KIKI_HOME_HOST}/credentials" ]]; then
  cp -R "${SEED_HOME_HOST}/credentials" "${KIKI_HOME_HOST}/credentials"
fi

if [[ "${KIKI_SERVER_E2E_SKIP_BUILD:-0}" != "1" ]]; then
  docker build \
    -t "${IMAGE}" \
    -f "${PACKAGE_DIR}/Dockerfile" \
    --build-arg "BASE_IMAGE=${BASE_IMAGE}" \
    "${PACKAGE_DIR}"
fi

docker rm -f "${CONTAINER}" >/dev/null 2>&1 || true

read -r -d '' container_script <<'EOS' || true
set -euo pipefail

cd /source
while IFS= read -r -d '' file; do
  if [[ -f "${file}" || -L "${file}" ]]; then printf '%s\0' "${file}"; fi
done | tar --null --no-recursion -T - -cf - | tar -C /workspace/klient-e2e -xf -
cd /workspace/klient-e2e
mkdir -p "${KIKI_HOME}/server" "${KIKI_SERVER_E2E_REPORT_DIR}" "${TMPDIR}" /data/server-e2e-reports/docker
rm -f "${KIKI_HOME}/server/lock"

pnpm install --frozen-lockfile --prefer-offline
pnpm run build:packages

server_log="/data/server-e2e-reports/docker/server.log"
: > "${server_log}"

echo "[server-e2e:docker] starting server on container-local ${KIKI_SERVER_URL}"
pnpm dev:server \
  --port "${KIKI_SERVER_E2E_PORT}" \
  --log-level debug \
  >"${server_log}" 2>&1 &
server_pid=$!

cleanup() {
  status=$?
  if kill -0 "${server_pid}" >/dev/null 2>&1; then
    kill "${server_pid}" >/dev/null 2>&1 || true
    wait "${server_pid}" >/dev/null 2>&1 || true
  fi
  exit "${status}"
}
trap cleanup EXIT INT TERM

ready=0
for attempt in $(seq 1 90); do
  if [[ -s "${KIKI_HOME}/server.local-owner" ]] &&
    KIKI_SERVER_E2E_TOKEN="$(<"${KIKI_HOME}/server.local-owner")" &&
    curl -fsS -H "Authorization: Bearer ${KIKI_SERVER_E2E_TOKEN}" "${KIKI_SERVER_URL}/api/meta" >/tmp/server-meta.json 2>/tmp/server-curl.err; then
    export KIKI_SERVER_E2E_TOKEN
    ready=1
    echo "[server-e2e:docker] server ready: $(cat /tmp/server-meta.json)"
    break
  fi
  if ! kill -0 "${server_pid}" >/dev/null 2>&1; then
    echo "[server-e2e:docker] server exited before readiness" >&2
    tail -n 200 "${server_log}" >&2 || true
    exit 1
  fi
  sleep 1
done

if [[ "${ready}" != "1" ]]; then
  echo "[server-e2e:docker] server did not become ready within 90s" >&2
  cat /tmp/server-curl.err >&2 || true
  tail -n 200 "${server_log}" >&2 || true
  exit 1
fi

cd packages/klient
pnpm test
EOS

docker_args=(
  run
  --rm
  --interactive
  --init
  --name "${CONTAINER}"
  --workdir /workspace/klient-e2e
  --env "KIKI_HOME=${KIKI_HOME_CONTAINER}"
  --env "KIKI_SERVER_E2E_PORT=${PORT}"
  --env "KIKI_SERVER_URL=http://127.0.0.1:${PORT}"
  --env "KIKI_SERVER_E2E_REPORT_DIR=${REPORT_DIR_CONTAINER}"
  --env "TMPDIR=${TMPDIR_CONTAINER}"
  --env "TERM=xterm-256color"
  --env "TZ=Asia/Shanghai"
  --env "npm_config_store_dir=/data/pnpm-store"
  --env "npm_config_package_import_method=copy"
  --volume "${REPO_ROOT}:/source:ro"
  --volume "${PNPM_STORE_HOST}:/data/pnpm-store"
  --volume "${KIKI_HOME_HOST}:${KIKI_HOME_CONTAINER}"
  --volume "${REPORT_ROOT_HOST}:${REPORT_ROOT_CONTAINER}"
)

echo "[server-e2e:docker] running ${IMAGE} without host port publishing"
set +e
git -C "${REPO_ROOT}" ls-files --cached --others --exclude-standard -z |
  docker "${docker_args[@]}" "${IMAGE}" bash -lc "${container_script}"
status=$?
set -e

echo "[server-e2e:docker] report: ${REPORT_DIR_HOST}/index.html"
echo "[server-e2e:docker] server log: ${REPORT_ROOT_HOST}/server.log"
exit "${status}"
