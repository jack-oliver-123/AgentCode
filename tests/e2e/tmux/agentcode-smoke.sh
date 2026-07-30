#!/usr/bin/env bash
# This script is kept LF-only by .gitattributes for native Windows Bash.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
TMP_DIR="$(mktemp -d)"
HOME_DIR="$TMP_DIR/home"
SESSION_NAME="agentcode-smoke-$$"
TMUX_SOCKET="agentcode-smoke-$$"
MOCK_STDOUT="$TMP_DIR/mock-sse.stdout"
MOCK_STDERR="$TMP_DIR/mock-sse.stderr"
MOCK_URL_FILE="$TMP_DIR/mock-sse.url"
MOCK_REQUEST_LOG="$TMP_DIR/mock-sse-requests.jsonl"
PIN_UPDATE_GATE_FILE="$TMP_DIR/pin-update.ready"
CHILD_STEER_GATE_FILE="$TMP_DIR/child-steer.ready"
PANE_LOG="$TMP_DIR/tmux-pane.log"
PACK_OUTPUT="$TMP_DIR/npm-pack.out"
WATCH_DROP_LOG=""
RECOVER_WRITE_AT_MS=""
NEW_SKILL_WRITE_AT_MS=""
ISOLATED_LAYOUT_PANE=""
MOCK_PID=""
SENTINEL_API_KEY="sk-agentcode-e2e-secret-should-not-appear"
SENTINEL_PREFIX="sk-agentcode"
SENTINEL_SUFFIX="should-not-appear"

run_tmux() {
  if [[ "${OS:-}" == "Windows_NT" ]]; then
    MSYS2_ARG_CONV_EXCL='*' timeout --signal=TERM --kill-after=2s 10s tmux -L "$TMUX_SOCKET" "$@"
    return
  fi
  tmux -L "$TMUX_SOCKET" "$@"
}

cleanup() {
  if run_tmux has-session -t "$SESSION_NAME" 2>/dev/null; then
    run_tmux kill-session -t "$SESSION_NAME" >/dev/null 2>&1 || true
  fi
  run_tmux kill-server >/dev/null 2>&1 || true

  if [[ -n "$MOCK_PID" ]] && kill -0 "$MOCK_PID" 2>/dev/null; then
    kill "$MOCK_PID" >/dev/null 2>&1 || true
    wait "$MOCK_PID" 2>/dev/null || true
  fi

  if [[ "${OS:-}" == "Windows_NT" ]]; then
    if ! timeout --signal=TERM --kill-after=2s 30s rm -rf -- "$TMP_DIR"; then
      printf 'E2E smoke cleanup warning: temporary directory retained: %s\n' "$TMP_DIR" >&2
    fi
    return
  fi
  rm -rf -- "$TMP_DIR"
}
trap cleanup EXIT

fail() {
  printf 'E2E smoke failed: %s\n' "$1" >&2

  if run_tmux has-session -t "$SESSION_NAME" 2>/dev/null; then
    printf '\n--- tmux pane ---\n' >&2
    capture_pane | redact_output >&2 || true
    printf '\n--- tmux pane state ---\n' >&2
    run_tmux list-panes -t "$SESSION_NAME" -F 'command=#{pane_current_command} dead=#{pane_dead} status=#{pane_dead_status} pid=#{pane_pid}' >&2 || true
  fi

  if [[ -s "$PANE_LOG" ]]; then
    printf '\n--- tmux pane log ---\n' >&2
    redact_output < "$PANE_LOG" >&2 || true
  fi

  if [[ -s "$MOCK_STDERR" ]]; then
    printf '\n--- mock SSE stderr ---\n' >&2
    sed 's/^/mock: /' "$MOCK_STDERR" | redact_output >&2 || true
  fi

  if [[ -s "$MOCK_REQUEST_LOG" ]]; then
    printf '\n--- mock request log summary ---\n' >&2
    printf 'requests: %s\n' "$(wc -l < "$MOCK_REQUEST_LOG")" >&2
    for marker in task18-shared old-run new-run; do
      printf '%s: %s\n' "$marker" "$(grep -Foc "$marker" "$MOCK_REQUEST_LOG" || true)" >&2
    done
  fi

  if [[ -s "$WATCH_DROP_LOG" ]]; then
    printf 'watch registrations intercepted: %s\n' "$(grep -Fc '"event":"watch-registration"' "$WATCH_DROP_LOG" || true)" >&2
  fi

  exit 1
}

redact_output() {
  sed "s/${SENTINEL_API_KEY}/<redacted-api-key>/g; s/${SENTINEL_PREFIX}/<redacted-api-key-prefix>/g; s/${SENTINEL_SUFFIX}/<redacted-api-key-suffix>/g"
}

has_sentinel_leak() {
  local text="$1"
  [[ "$text" == *"$SENTINEL_API_KEY"* || "$text" == *"$SENTINEL_PREFIX"* || "$text" == *"$SENTINEL_SUFFIX"* ]]
}

require_command() {
  local name="$1"
  if ! command -v "$name" >/dev/null 2>&1; then
    printf 'E2E smoke blocked: required command not found: %s\n' "$name" >&2
    exit 2
  fi
}

capture_pane() {
  run_tmux capture-pane -p -t "$SESSION_NAME" -S -200
}

capture_visible_pane() {
  run_tmux capture-pane -p -t "$SESSION_NAME"
}

append_pane_snapshot() {
  local pane_content="$1"

  {
    printf '\n--- pane snapshot ---\n'
    printf '%s\n' "$pane_content" | redact_output
  } >> "$PANE_LOG"
}

wait_for_pane_text() {
  local expected="$1"
  local timeout_seconds="$2"
  local deadline=$((SECONDS + timeout_seconds))
  local pane_content=""

  while (( SECONDS < deadline )); do
    pane_content="$(capture_pane)"
    if has_sentinel_leak "$pane_content"; then
      append_pane_snapshot "$pane_content"
      fail 'sentinel API key leaked into tmux pane snapshot'
    fi

    if [[ "$pane_content" == *"$expected"* ]]; then
      append_pane_snapshot "$pane_content"
      return 0
    fi
    sleep 0.2
  done

  pane_content="$(capture_pane)"
  if has_sentinel_leak "$pane_content"; then
    append_pane_snapshot "$pane_content"
    fail 'sentinel API key leaked into tmux pane snapshot'
  fi
  if [[ "$pane_content" == *"$expected"* ]]; then
    append_pane_snapshot "$pane_content"
    return 0
  fi

  append_pane_snapshot "$pane_content"
  fail "timed out waiting for pane text: $expected"
}

wait_for_visible_pane_text() {
  local expected="$1"
  local timeout_seconds="$2"
  local deadline=$((SECONDS + timeout_seconds))

  while (( SECONDS < deadline )); do
    local pane_content
    pane_content="$(capture_visible_pane)"
    if has_sentinel_leak "$pane_content"; then
      append_pane_snapshot "$pane_content"
      fail 'sentinel API key leaked into visible tmux pane snapshot'
    fi
    if [[ "$pane_content" == *"$expected"* ]]; then
      return 0
    fi
    sleep 0.2
  done

  fail "timed out waiting for visible pane text: $expected"
}

wait_for_visible_pane_without_text() {
  local unexpected="$1"
  local timeout_seconds="$2"
  local deadline=$((SECONDS + timeout_seconds))

  while (( SECONDS < deadline )); do
    local pane_content
    pane_content="$(capture_visible_pane)"
    if has_sentinel_leak "$pane_content"; then
      append_pane_snapshot "$pane_content"
      fail 'sentinel API key leaked into visible tmux pane snapshot'
    fi
    if [[ "$pane_content" != *"$unexpected"* ]]; then
      return 0
    fi
    sleep 0.2
  done

  fail "timed out waiting for visible pane text to disappear: $unexpected"
}

wait_for_composer_text() {
  local expected="$1"
  local timeout_seconds="$2"
  local deadline=$((SECONDS + timeout_seconds))
  local pane_content=""

  while (( SECONDS < deadline )); do
    pane_content="$(capture_visible_pane)"
    if has_sentinel_leak "$pane_content"; then
      append_pane_snapshot "$pane_content"
      fail 'sentinel API key leaked into visible tmux pane snapshot'
    fi
    if [[ "$pane_content" == *"❯ $expected"* ]]; then
      return 0
    fi
    sleep 0.2
  done

  pane_content="$(capture_visible_pane)"
  if [[ "$pane_content" == *"❯ $expected"* ]]; then
    return 0
  fi

  fail "timed out waiting for composer text: $expected"
}

wait_for_pane_ready() {
  local timeout_seconds="$1"
  local deadline=$((SECONDS + timeout_seconds))
  local pane_content=""

  while (( SECONDS < deadline )); do
    pane_content="$(capture_pane)"
    if [[ -n "${pane_content//[[:space:]]/}" ]]; then
      append_pane_snapshot "$pane_content"
      return 0
    fi
    sleep 0.2
  done

  append_pane_snapshot "$pane_content"
  fail 'timed out waiting for tmux shell to become ready'
}

send_prompt() {
  local text="$1"

  run_tmux send-keys -t "$SESSION_NAME" -l "$text"
  wait_for_composer_text "$text" 15
  run_tmux send-keys -t "$SESSION_NAME" C-m
}

send_queued_prompt() {
  local text="$1"

  run_tmux send-keys -t "$SESSION_NAME" -l "$text"
  wait_for_composer_text "$text" 15
  run_tmux send-keys -t "$SESSION_NAME" M-Enter
}

send_runtime_control() {
  local command="$1"

  run_tmux send-keys -t "$SESSION_NAME" -l '/'
  wait_for_visible_pane_text 'Runtime control: /' 5
  run_tmux send-keys -t "$SESSION_NAME" -l "${command#/}"
  wait_for_visible_pane_text "Runtime control: $command" 5
  run_tmux send-keys -t "$SESSION_NAME" C-m
}

wait_for_updated_pin_projection() {
  local timeout_seconds="$1"
  local deadline=$((SECONDS + timeout_seconds))

  while (( SECONDS < deadline )); do
    wait_for_visible_pane_text 'Ask AgentCode about this project' 30
    send_prompt '/skills show pin'
    sleep 1
    local pane_content
    pane_content="$(capture_pane)"
    if has_sentinel_leak "$pane_content"; then
      append_pane_snapshot "$pane_content"
      fail 'sentinel API key leaked while polling the updated Skill projection'
    fi
    if [[ "$pane_content" == *'Pins the updated project procedure'* ]]; then
      append_pane_snapshot "$pane_content"
      return 0
    fi
    sleep 1
  done

  fail 'timed out waiting for the updated pin Skill projection'
}

wait_for_invalid_recover_projection() {
  local timeout_seconds="$1"
  local deadline=$((SECONDS + timeout_seconds))

  while (( SECONDS < deadline )); do
    wait_for_visible_pane_text 'Ask AgentCode about this project' 30
    send_prompt '/skills'
    # Windows psmux can omit transient panel-focus frames, but retains the rendered catalog.
    sleep 1
    local pane_content
    pane_content="$(capture_pane)"
    if has_sentinel_leak "$pane_content"; then
      append_pane_snapshot "$pane_content"
      fail 'sentinel API key leaked while polling the invalid recover Skill projection'
    fi
    if [[ "$pane_content" == *'recover |'* && "$pane_content" == *'invalid_yaml'* ]]; then
      append_pane_snapshot "$pane_content"
      return 0
    fi
    run_tmux send-keys -t "$SESSION_NAME" Escape
    sleep 0.5
  done

  fail 'timed out waiting for the invalid recover Skill projection'
}

wait_for_available_skill_projection() {
  local name="$1"
  local timeout_seconds="$2"
  local deadline=$((SECONDS + timeout_seconds))

  while (( SECONDS < deadline )); do
    wait_for_visible_pane_text 'Ask AgentCode about this project' 30
    send_prompt '/skills'
    sleep 1
    local pane_content
    pane_content="$(capture_pane)"
    if has_sentinel_leak "$pane_content"; then
      append_pane_snapshot "$pane_content"
      fail "sentinel API key leaked while polling the available $name Skill projection"
    fi
    if [[ "$pane_content" == *"$name | project .agentcode | shared"* ]]; then
      append_pane_snapshot "$pane_content"
      run_tmux send-keys -t "$SESSION_NAME" Escape
      sleep 0.5
      return 0
    fi
    run_tmux send-keys -t "$SESSION_NAME" Escape
    sleep 0.5
  done

  fail "timed out waiting for the available $name Skill projection"
}

wait_for_isolated_layout_projection() {
  local timeout_seconds="$1"
  local deadline=$((SECONDS + timeout_seconds))
  local pane_content=""

  while (( SECONDS < deadline )); do
    pane_content="$(capture_visible_pane)"
    if has_sentinel_leak "$pane_content"; then
      append_pane_snapshot "$pane_content"
      fail 'sentinel API key leaked in the isolated Skill modal layout'
    fi

    local complete=1
    local expected
    for expected in 'Skills | generation' 'run_command' '[1]' '[4]' 'Type / for runtime controls'; do
      if [[ "$pane_content" != *"$expected"* ]]; then
        complete=0
        break
      fi
    done
    if (( complete )); then
      ISOLATED_LAYOUT_PANE="$pane_content"
      append_pane_snapshot "$pane_content"
      return 0
    fi
    sleep 0.2
  done

  append_pane_snapshot "$pane_content"
  fail 'timed out waiting for a complete isolated Skill modal layout projection'
}

wait_for_mock_url() {
  local deadline=$((SECONDS + 10))
  local url=""

  while (( SECONDS < deadline )); do
    if [[ -s "$MOCK_URL_FILE" ]]; then
      IFS= read -r url < "$MOCK_URL_FILE"
      if [[ "$url" == http://127.0.0.1:* ]]; then
        printf '%s\n' "$url"
        return 0
      fi
    fi

    if [[ -n "$MOCK_PID" ]] && ! kill -0 "$MOCK_PID" 2>/dev/null; then
      fail 'mock SSE server exited before printing its URL'
    fi

    sleep 0.1
  done

  fail 'timed out waiting for mock SSE server URL'
}

wait_for_request_log_text() {
  local expected="$1"
  local timeout_seconds="$2"
  local deadline=$((SECONDS + timeout_seconds))

  while (( SECONDS < deadline )); do
    if [[ -f "$MOCK_REQUEST_LOG" ]] && grep -Fq "$expected" "$MOCK_REQUEST_LOG"; then
      return 0
    fi
    if [[ -n "$MOCK_PID" ]] && ! kill -0 "$MOCK_PID" 2>/dev/null; then
      fail 'mock SSE server exited while waiting for request evidence'
    fi
    sleep 0.1
  done

  fail "timed out waiting for mock request evidence: $expected"
}

wait_for_request_log_count() {
  local expected="$1"
  local minimum_count="$2"
  local timeout_seconds="$3"
  local deadline=$((SECONDS + timeout_seconds))

  while (( SECONDS < deadline )); do
    local count=0
    if [[ -f "$MOCK_REQUEST_LOG" ]]; then
      count="$(grep -Fc "$expected" "$MOCK_REQUEST_LOG" || true)"
    fi
    if (( count >= minimum_count )); then
      return 0
    fi
    if [[ -n "$MOCK_PID" ]] && ! kill -0 "$MOCK_PID" 2>/dev/null; then
      fail 'mock SSE server exited while waiting for request count evidence'
    fi
    sleep 0.1
  done

  fail "timed out waiting for $minimum_count mock requests containing: $expected"
}

now_ms() {
  date +%s%3N
}

write_project_config() {
  local project_dir="$1"
  local mock_url="$2"

  mkdir -p "$project_dir/.agentcode"
  cat > "$project_dir/.agentcode/config.yaml" <<YAML
protocol: openai
model: e2e-openai-model
base_url: $mock_url/v1
api_key: $SENTINEL_API_KEY
permission_mode: yolo
request:
  timeout_ms: 60000
ui:
  show_thinking: false
YAML
}

write_tool_fixture() {
  local project_dir="$1"

  cat > "$project_dir/tool-fixture.txt" <<'TEXT'
fixture says tool loop works
TEXT

  cat > "$project_dir/AGENTCODE.md" <<'TEXT'
TASK09_E2E_PROJECT_RULE
TEXT
}

write_pin_skill() {
  local project_dir="$1"
  local version="$2"
  local skill_dir="$project_dir/.agentcode/skills/pin"

  mkdir -p "$skill_dir"
  if [[ "$version" == 'old' ]]; then
    cat > "$skill_dir/SKILL.md" <<'MARKDOWN'
---
name: pin
description: "Pins a project procedure and one resource for Task 18 E2E verification."
metadata:
  agentcode.execution: shared
  agentcode.visible-tools: "read_file"
---
# PIN_OLD_SOP

Use the old pinned procedure for: $ARGUMENTS
MARKDOWN
    cat > "$skill_dir/guide.txt" <<'TEXT'
PIN_OLD_RESOURCE
TEXT
    return
  fi

  node - "$skill_dir" <<'NODE'
const { writeFileSync } = require('node:fs');
const { join } = require('node:path');
const skillDir = process.argv[2];

writeFileSync(join(skillDir, 'guide.txt'), 'PIN_NEW_RESOURCE\n', 'utf8');
writeFileSync(join(skillDir, 'SKILL.md'), `---
name: pin
description: "Pins the updated project procedure and resource for Task 18 E2E verification."
metadata:
  agentcode.execution: shared
  agentcode.visible-tools: "read_file"
---
# PIN_NEW_SOP

Use the new pinned procedure for: $ARGUMENTS
`, 'utf8');
NODE
}

write_polling_only_preload() {
  local project_dir="$1"

  cat > "$project_dir/.agentcode/e2e-polling-only.cjs" <<'JAVASCRIPT'
const fs = require('node:fs');
const { EventEmitter } = require('node:events');
const { syncBuiltinESMExports } = require('node:module');

const record = (event, details = {}) => {
  const logPath = process.env.AGENTCODE_E2E_WATCH_DROP_LOG;
  if (logPath) fs.appendFileSync(logPath, `${JSON.stringify({ event, at: Date.now(), ...details })}\n`, 'utf8');
};

fs.watch = (path) => {
  record('watch-registration', { path: String(path) });
  const watcher = new EventEmitter();
  watcher.close = () => watcher.emit('close');
  watcher.ref = () => watcher;
  watcher.unref = () => watcher;
  return watcher;
};
syncBuiltinESMExports();
JAVASCRIPT
}

write_recover_skill() {
  local project_dir="$1"
  local version="$2"
  local skill_dir="$project_dir/.agentcode/skills/recover"

  mkdir -p "$skill_dir"
  if [[ "$version" == 'invalid' ]]; then
    cat > "$skill_dir/SKILL.md" <<'MARKDOWN'
---
name: [
---
# RECOVER_INVALID_SOP
MARKDOWN
    return
  fi

  cat > "$skill_dir/SKILL.md" <<'MARKDOWN'
---
name: recover
description: "Recovers an in-place invalid Skill through polling-only reload."
metadata:
  agentcode.execution: shared
  agentcode.visible-tools: ""
---
# RECOVER_VALID_SOP

Recovered arguments: $ARGUMENTS
MARKDOWN
}

write_new_polling_skill() {
  local project_dir="$1"
  local skill_dir="$project_dir/.agentcode/skills/newskill"

  mkdir -p "$skill_dir"
  cat > "$skill_dir/SKILL.md" <<'MARKDOWN'
---
name: newskill
description: "Appears as a new package through root polling when watch events are dropped."
metadata:
  agentcode.execution: shared
  agentcode.visible-tools: ""
---
# NEW_POLLING_SKILL_SOP

New package arguments: $ARGUMENTS
MARKDOWN
}

initialize_review_fixture() {
  local project_dir="$1"

  cat > "$project_dir/.gitignore" <<'TEXT'
node_modules/
.agentcode/
start-agentcode.cmd
start-agentcode.sh
TEXT
  git -C "$project_dir" init -q
  git -C "$project_dir" add .gitignore AGENTCODE.md tool-fixture.txt
  git -C "$project_dir" -c user.name='AgentCode E2E' -c user.email='agentcode@example.invalid' commit -qm 'fixture'
  printf 'review fixture change\n' > "$project_dir/review-fixture.txt"
}

write_launcher() {
  local project_dir="$1"
  local home_dir="$HOME_DIR"
  local preload="$project_dir/.agentcode/e2e-polling-only.cjs"
  local watch_log="$project_dir/.agentcode/e2e-watch-drop.jsonl"

  if [[ "${OS:-}" == "Windows_NT" ]]; then
    local launcher="$project_dir/start-agentcode.cmd"
    local project_dir_windows
    local home_dir_windows
    local preload_windows
    local watch_log_windows
    project_dir_windows="$(cygpath -w "$project_dir")"
    home_dir_windows="$(cygpath -w "$home_dir")"
    preload_windows="$(cygpath -w "$preload")"
    watch_log_windows="$(cygpath -w "$watch_log")"

    {
      printf '@echo off\r\n'
      printf 'cd /d "%s"\r\n' "$project_dir_windows"
      printf 'set "HOME=%s"\r\n' "$home_dir_windows"
      printf 'set "USERPROFILE=%s"\r\n' "$home_dir_windows"
      printf 'set "NODE_OPTIONS=--require=%s"\r\n' "$preload_windows"
      printf 'set "AGENTCODE_E2E_WATCH_DROP_LOG=%s"\r\n' "$watch_log_windows"
      printf 'call node_modules\\.bin\\agentcode.cmd %%*\r\n'
    } > "$launcher"
    cygpath -w "$launcher"
    return
  fi

  local launcher="$project_dir/start-agentcode.sh"

  {
    printf '#!/usr/bin/env bash\n'
    printf 'set -euo pipefail\n'
    printf 'export PATH=%q\n' "$PATH"
    printf 'export HOME=%q\n' "$home_dir"
    printf 'export NODE_OPTIONS=%q\n' "--require=$preload"
    printf 'export AGENTCODE_E2E_WATCH_DROP_LOG=%q\n' "$watch_log"
    printf 'cd %q\n' "$project_dir"
    printf 'exec ./node_modules/.bin/agentcode "$@"\n'
  } > "$launcher"
  chmod +x "$launcher"
  printf '%s\n' "$launcher"
}

require_command tmux
require_command node
require_command npm
require_command git

if [[ ! -f "$ROOT_DIR/dist/cli/main.js" ]]; then
  printf 'E2E smoke blocked: build output missing. Run `npm run build` first.\n' >&2
  exit 2
fi

cd "$ROOT_DIR"
MOCK_REQUEST_LOG_TARGET="$MOCK_REQUEST_LOG"
PIN_UPDATE_GATE_TARGET="$PIN_UPDATE_GATE_FILE"
CHILD_STEER_GATE_TARGET="$CHILD_STEER_GATE_FILE"
if [[ "${OS:-}" == "Windows_NT" ]]; then
  MOCK_REQUEST_LOG_TARGET="$(cygpath -w "$MOCK_REQUEST_LOG")"
  PIN_UPDATE_GATE_TARGET="$(cygpath -w "$PIN_UPDATE_GATE_FILE")"
  CHILD_STEER_GATE_TARGET="$(cygpath -w "$CHILD_STEER_GATE_FILE")"
fi
AGENTCODE_MOCK_SSE_DELAY_MS=3000 AGENTCODE_MOCK_SSE_TRACE=1 AGENTCODE_MOCK_SSE_URL_FILE="$MOCK_URL_FILE" AGENTCODE_MOCK_SSE_REQUEST_LOG="$MOCK_REQUEST_LOG_TARGET" AGENTCODE_MOCK_SSE_PIN_UPDATE_GATE_FILE="$PIN_UPDATE_GATE_TARGET" AGENTCODE_MOCK_SSE_CHILD_STEER_GATE_FILE="$CHILD_STEER_GATE_TARGET" node --import tsx/esm tests/helpers/mockSseCli.ts > "$MOCK_STDOUT" 2> "$MOCK_STDERR" &
MOCK_PID="$!"
MOCK_URL="$(wait_for_mock_url)"

PACKAGE_TARBALL="$(npm pack --pack-destination "$TMP_DIR" --silent > "$PACK_OUTPUT" && tail -n 1 "$PACK_OUTPUT")"
PACKAGE_TARBALL_PATH="$TMP_DIR/$PACKAGE_TARBALL"

PROJECT_DIR="$TMP_DIR/project"
mkdir -p "$PROJECT_DIR" "$HOME_DIR"
npm install --prefix "$PROJECT_DIR" --no-save --ignore-scripts --no-audit --no-fund --prefer-offline "$PACKAGE_TARBALL_PATH" >/dev/null
write_project_config "$PROJECT_DIR" "$MOCK_URL"
write_tool_fixture "$PROJECT_DIR"
write_pin_skill "$PROJECT_DIR" old
write_polling_only_preload "$PROJECT_DIR"
initialize_review_fixture "$PROJECT_DIR"
LAUNCHER="$(write_launcher "$PROJECT_DIR")"
WATCH_DROP_LOG="$PROJECT_DIR/.agentcode/e2e-watch-drop.jsonl"

if [[ ! -x "$PROJECT_DIR/node_modules/.bin/agentcode" ]]; then
  fail 'installed package did not expose an executable agentcode bin'
fi

if [[ ! -f "$PROJECT_DIR/node_modules/agentcode/dist/cli/main.js" ]]; then
  fail 'installed package did not include dist/cli/main.js'
fi

DEEP_IMPORT_STDERR="$TMP_DIR/deep-import.stderr"
if (cd "$PROJECT_DIR" && node --input-type=module -e "await import('agentcode/dist/agent/ControlToolPort.internal.js')" 2> "$DEEP_IMPORT_STDERR"); then
  fail 'installed package exposed the internal control tool port through a deep import'
fi
if ! grep -q 'ERR_PACKAGE_PATH_NOT_EXPORTED' "$DEEP_IMPORT_STDERR"; then
  fail 'installed package rejected the internal deep import for an unexpected reason'
fi

if ! run_tmux new-session -d -s "$SESSION_NAME" -x 100 -y 30; then
  printf 'E2E smoke blocked: tmux/psmux command is present but cannot create an interactive shell session.\n' >&2
  exit 2
fi

TMUX_PATH="$PATH"
if [[ "${OS:-}" == "Windows_NT" ]]; then
  TMUX_PATH="$(cygpath -wp "$PATH")"
fi
run_tmux set-environment -t "$SESSION_NAME" PATH "$TMUX_PATH"
run_tmux set-option -t "$SESSION_NAME" history-limit 2000 >/dev/null
wait_for_pane_ready 10
run_tmux send-keys -t "$SESSION_NAME" -l "\"$LAUNCHER\""
run_tmux send-keys -t "$SESSION_NAME" C-m

wait_for_pane_text 'Ask AgentCode' 60
wait_for_pane_text 'ready' 5
wait_for_pane_text 'model: e2e-openai-model' 5
wait_for_pane_text 'provider: openai' 5
wait_for_pane_text 'config: project' 5
if [[ ! -s "$WATCH_DROP_LOG" ]] || ! grep -Fq '"event":"watch-registration"' "$WATCH_DROP_LOG"; then
  fail 'polling-only preload did not intercept Skill watcher registrations'
fi

# Task 18 shared Skills: catalog disclosure, unioned tools, pinned reload, and resume.
send_prompt '/skills'
wait_for_pane_text 'Skills | generation' 8
wait_for_pane_text 'Counts: available' 8
SKILL_CATALOG_PANE="$(capture_visible_pane)"
if [[ "$SKILL_CATALOG_PANE" == *'PIN_OLD_SOP'* || "$SKILL_CATALOG_PANE" == *'PIN_OLD_RESOURCE'* || "$SKILL_CATALOG_PANE" == *'skill-invocation-binding'* ]]; then
  fail 'Skill catalog panel leaked SOP, resource, or invocation binding content'
fi
run_tmux send-keys -t "$SESSION_NAME" Escape
sleep 1

send_prompt '/commit task18-shared'
wait_for_pane_text 'TASK18_SHARED_COMMIT_COMPLETE' 12
wait_for_pane_text 'skills:1' 5

send_prompt '/pin old-run'
wait_for_request_log_text 'old-run' 5
write_pin_skill "$PROJECT_DIR" new
touch "$PIN_UPDATE_GATE_FILE"
wait_for_pane_text 'TASK18_PIN_OLD_RUN_COMPLETE' 15
wait_for_pane_text 'skills:2' 5
send_prompt '/skills status'
wait_for_pane_text '"active": 2' 8

# The watcher must publish the updated definition before the next top-level run.
wait_for_updated_pin_projection 120
send_prompt '/pin new-run'
wait_for_pane_text 'TASK18_PIN_NEW_RUN_COMPLETE' 12

send_prompt 'hello from tmux'
if [[ "${OS:-}" == "Windows_NT" ]]; then
  # psmux exposes the final Ink frame but not reliable intermediate redraws.
  wait_for_pane_text 'streammarker first answer' 12
else
  wait_for_pane_text 'generating' 5
  wait_for_pane_text 'Waiting for model response' 5
  wait_for_pane_text 'streammarker' 5

  PARTIAL_PANE="$(capture_pane)"
  if [[ "$PARTIAL_PANE" == *'streammarker first answer'* ]]; then
    fail 'first response appeared all at once; expected a visible partial streaming state'
  fi

  wait_for_pane_text 'streammarker first answer' 8
fi
sleep 1

send_prompt 'second question'
wait_for_visible_pane_text 'I remember first answer.' 10
wait_for_visible_pane_text 'SECOND-LONG-LINE-23' 10
wait_for_visible_pane_text 'second question' 10
wait_for_visible_pane_text 'Ask AgentCode about this project' 10

TWO_TURN_VISIBLE_PANE="$(capture_visible_pane)"
if [[ "$TWO_TURN_VISIBLE_PANE" == *'FIRST-LONG-'* || "$TWO_TURN_VISIBLE_PANE" == *'streammarker first answer'* ]]; then
  fail 'first-turn characters remained in the visible pane after the second long response'
fi

send_prompt 'please read the fixture file'
wait_for_pane_text 'Tool summary: fixture says tool loop works.' 15

SESSION_DIR="$PROJECT_DIR/.agentcode/sessions"
mapfile -t SESSION_FILES < <(find "$SESSION_DIR" -maxdepth 1 -type f -name '*.jsonl' -print)
if [[ "${#SESSION_FILES[@]}" -ne 1 ]]; then
  fail "expected exactly one session archive, found ${#SESSION_FILES[@]}"
fi
SESSION_FILE="${SESSION_FILES[0]}"
if ! SESSION_LINE_COUNT="$(node - "$SESSION_FILE" <<'NODE'
const { readFileSync } = require('node:fs');
const filePath = process.argv[2];
const lines = readFileSync(filePath, 'utf8').trimEnd().split(/\r?\n/).filter(Boolean);
const messages = lines.map((line) => JSON.parse(line));
if (messages.length < 8) process.exit(1);
if (!messages.some((message) => message.role === 'user' && message._ui?.author === 'user')) process.exit(1);
if (!messages.some((message) => message.role === 'assistant' && message._ui?.author === 'agent')) process.exit(1);
if (!messages.some((message) => Array.isArray(message.toolCalls) && message._ui === undefined)) process.exit(1);
if (!messages.some((message) => message.role === 'tool' && message._ui === undefined)) process.exit(1);
process.stdout.write(String(messages.length));
NODE
)"; then
  fail 'session archive did not contain valid task09 JSONL records'
fi

run_tmux send-keys -t "$SESSION_NAME" C-c
sleep 1
run_tmux clear-history -t "$SESSION_NAME" >/dev/null 2>&1 || true
run_tmux send-keys -t "$SESSION_NAME" -l "\"$LAUNCHER\" --resume"
run_tmux send-keys -t "$SESSION_NAME" C-m
wait_for_pane_text 'Esc / q / Ctrl-C' 60
run_tmux send-keys -t "$SESSION_NAME" C-m
wait_for_visible_pane_without_text 'Esc / q / Ctrl-C' 60
wait_for_visible_pane_text 'Ask AgentCode' 60
wait_for_pane_text 'Tool summary: fixture says tool loop works.' 10
wait_for_visible_pane_text 'skills:2' 60
send_prompt '/skills status'
wait_for_pane_text '"active": 2' 8
sleep 1

send_prompt 'after resume'
wait_for_request_log_text 'after resume' 15
wait_for_pane_text 'Resume context is active.' 15

send_prompt 'remember: never use the any type'
wait_for_pane_text 'Preference recorded.' 15

MEMORY_INDEX="$PROJECT_DIR/.agentcode/memory/MEMORY.md"
MEMORY_DEADLINE=$((SECONDS + 15))
while (( SECONDS < MEMORY_DEADLINE )); do
  if [[ -f "$MEMORY_INDEX" ]] && grep -q '(no-any.md)' "$MEMORY_INDEX"; then
    break
  fi
  sleep 0.2
done
if [[ ! -f "$MEMORY_INDEX" ]] || ! grep -q '(no-any.md)' "$MEMORY_INDEX"; then
  fail 'automatic note index was not created after the preference trigger'
fi
wait_for_visible_pane_text 'Ask AgentCode about this project' 60

mapfile -t RESUMED_SESSION_FILES < <(find "$SESSION_DIR" -maxdepth 1 -type f -name '*.jsonl' -print)
if [[ "${#RESUMED_SESSION_FILES[@]}" -ne 1 || "${RESUMED_SESSION_FILES[0]}" != "$SESSION_FILE" ]]; then
  fail 'resume created a fragmented session archive instead of continuing the selected file'
fi
RESUMED_LINE_COUNT="$(node -e "const fs=require('node:fs'); const lines=fs.readFileSync(process.argv[1],'utf8').trimEnd().split(/\\r?\\n/).filter(Boolean); for (const line of lines) JSON.parse(line); process.stdout.write(String(lines.length));" "$SESSION_FILE")"
if (( RESUMED_LINE_COUNT <= SESSION_LINE_COUNT )); then
  fail 'resumed conversation did not append new JSONL records'
fi

# Task 18 isolated Skill: child streaming, Steer, approval, Queue, Stop, and explicit resume.
send_prompt '/permission mode normal'
wait_for_visible_pane_without_text '/permission mode normal' 15
send_prompt '/permission status'
wait_for_pane_text '"selectedMode": "normal"' 15
wait_for_visible_pane_text 'Ask AgentCode about this project' 15
send_prompt '/skill test first-child'
wait_for_request_log_text 'first-child' 120
wait_for_pane_text 'TASK18_CHILD_TRANSIENT_TRACE' 45
send_prompt 'task18 child steer'
wait_for_pane_text 'Steer: task18 child steer' 5
touch "$CHILD_STEER_GATE_FILE"
wait_for_pane_text 'run_command' 120

send_runtime_control '/skills'
wait_for_isolated_layout_projection 8
ISOLATED_LAYOUT_LINES="$(printf '%s\n' "$ISOLATED_LAYOUT_PANE" | wc -l | tr -d '[:space:]')"
if (( ISOLATED_LAYOUT_LINES > 30 )); then
  fail "isolated Skill modal layout exceeded terminal height: $ISOLATED_LAYOUT_LINES lines"
fi
if [[ "$ISOLATED_LAYOUT_PANE" == *'PIN_NEW_SOP'* || "$ISOLATED_LAYOUT_PANE" == *'skill-invocation-binding'* ]]; then
  fail 'isolated Skill modal layout leaked SOP or invocation binding content'
fi

run_tmux send-keys -t "$SESSION_NAME" -l '2'
wait_for_request_log_count 'first-child' 2 120
run_tmux send-keys -t "$SESSION_NAME" Escape
wait_for_pane_text 'TASK18_CHILD_FIRST_SUMMARY' 45
wait_for_pane_text 'Skill result: test completed' 45

send_prompt '/skill test stop-child'
wait_for_request_log_text 'stop-child' 120
send_prompt '/skill test queued-child'
wait_for_pane_text 'queued: 1' 8
wait_for_visible_pane_text 'Steer this run or queue the next task' 15
send_prompt '/stop'
# Windows terminal ACL read-back can be slow under the full smoke-test load.
wait_for_pane_text 'Skill run stopped: test' 45
wait_for_pane_text 'queued: 1' 5
wait_for_pane_text 'paused' 5

send_prompt '/queue run'
wait_for_request_log_count 'queued-child' 2 120
wait_for_pane_text 'TASK18_CHILD_QUEUED_SUMMARY' 45
wait_for_pane_text 'Skill result: test completed' 45
# Windows archive, Queue, and ACL read-back can finish after the Provider summary under full smoke-test load.
wait_for_visible_pane_text 'Ask AgentCode about this project' 90

# Task 18 polling-only reload: invalid candidate repair and a newly created package.
write_recover_skill "$PROJECT_DIR" invalid
sleep 2.2
wait_for_invalid_recover_projection 120
run_tmux send-keys -t "$SESSION_NAME" Escape
sleep 0.5

RECOVER_WRITE_AT_MS="$(now_ms)"
write_recover_skill "$PROJECT_DIR" valid
wait_for_available_skill_projection recover 120
send_prompt '/recover repaired'
wait_for_pane_text 'TASK18_RECOVER_POLL_COMPLETE' 12

NEW_SKILL_WRITE_AT_MS="$(now_ms)"
write_new_polling_skill "$PROJECT_DIR"
wait_for_available_skill_projection newskill 120
send_prompt '/newskill created'
wait_for_pane_text 'TASK18_NEW_PACKAGE_POLL_COMPLETE' 12

# Task 10: exercise the real TUI command path and active-run controls.
send_prompt '/help review'
wait_for_pane_text 'Example: /review pr 42' 8
send_prompt '/status'
wait_for_pane_text 'runtime:' 8
wait_for_pane_text 'skill watch: ready' 8
send_prompt '/plan'
wait_for_pane_text 'Switched to plan mode' 8
send_prompt '/do'
wait_for_pane_text 'Switched to default mode' 8
send_prompt '/session current'
wait_for_pane_text '"agentMode": "default"' 8

send_prompt '/queue add runtime e2e task'
sleep 1
send_prompt 'e2e steer'
wait_for_pane_text 'Steer: e2e steer' 5
send_queued_prompt 'future e2e queue'
wait_for_pane_text 'queued: 2' 5
wait_for_visible_pane_text 'Steer this run or queue the next task' 15
send_prompt '/stop'
wait_for_pane_text 'paused' 10
send_prompt '/queue run'
wait_for_pane_text 'generating' 10
wait_for_visible_pane_text 'Steer this run or queue the next task' 15
send_prompt '/stop'
wait_for_pane_text 'paused' 10

send_prompt '/review'
wait_for_pane_text '[REVIEW]' 8
wait_for_pane_text '未发现符合报告阈值的问题。' 15

send_prompt '/clear "next"'
wait_for_visible_pane_text 'Ready for a new AgentCode conversation.' 60
send_prompt '/skills status'
wait_for_pane_text '"active": 0' 8
send_prompt '/session'
wait_for_pane_text 'Resume session' 8
OLD_SESSION_ID="$(basename "$SESSION_FILE" .jsonl)"
run_tmux send-keys -t "$SESSION_NAME" -l "$OLD_SESSION_ID"
run_tmux send-keys -t "$SESSION_NAME" C-m
wait_for_pane_text 'queued: 2' 60
wait_for_pane_text 'paused' 8

CHILD_ARCHIVE_DIR="$PROJECT_DIR/.agentcode/skill-workspaces/$OLD_SESSION_ID/archive"
if ! node - "$SESSION_FILE" "$CHILD_ARCHIVE_DIR" <<'NODE'
const { readdirSync, readFileSync } = require('node:fs');
const { join } = require('node:path');

function readJsonLines(filePath) {
  return readFileSync(filePath, 'utf8')
    .trimEnd()
    .split(/\r?\n/u)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

const mainRecords = readJsonLines(process.argv[2]);
const mainJson = JSON.stringify(mainRecords);
if (mainJson.includes('TASK18_CHILD_TRANSIENT_TRACE')) {
  throw new Error('main session archive contains transient child output');
}
if (!mainJson.includes('TASK18_CHILD_FIRST_SUMMARY') || !mainJson.includes('TASK18_CHILD_QUEUED_SUMMARY')) {
  throw new Error('main session archive omitted completed child summaries');
}
if (mainJson.includes('TASK18_CHILD_STOP_UNEXPECTED_SUMMARY')) {
  throw new Error('stopped child published an unexpected summary');
}

const archiveDir = process.argv[3];
const archiveFiles = readdirSync(archiveDir)
  .filter((name) => name.endsWith('.jsonl'))
  .map((name) => join(archiveDir, name));
if (archiveFiles.length < 3) throw new Error(`expected at least three child archives, found ${archiveFiles.length}`);
const childRecords = archiveFiles.flatMap(readJsonLines);
const childJson = JSON.stringify(childRecords);
if (!childJson.includes('TASK18_CHILD_TRANSIENT_TRACE')) {
  throw new Error('private child archives omitted transient child output');
}
if (childRecords.filter((record) => record.type === 'completed').length < 2) {
  throw new Error('private child archives omitted completed terminals');
}
if (childRecords.filter((record) => record.type === 'stopped').length < 1) {
  throw new Error('private child archives omitted the stopped terminal');
}
NODE
then
  fail 'isolated Skill archive boundary evidence was invalid'
fi

if ! node - "$MOCK_REQUEST_LOG" "$WATCH_DROP_LOG" "$RECOVER_WRITE_AT_MS" "$NEW_SKILL_WRITE_AT_MS" <<'NODE'
const { readFileSync } = require('node:fs');

const records = readFileSync(process.argv[2], 'utf8')
  .trimEnd()
  .split(/\r?\n/u)
  .filter(Boolean)
  .map((line) => JSON.parse(line));
const bodies = records.map((record) => record.body).filter((body) => body && typeof body === 'object');
const watchRecords = readFileSync(process.argv[3], 'utf8')
  .trimEnd()
  .split(/\r?\n/u)
  .filter(Boolean)
  .map((line) => JSON.parse(line));

function messages(body) {
  return Array.isArray(body.messages) ? body.messages : [];
}

function binding(body) {
  const requestMessages = messages(body);
  for (let index = requestMessages.length - 1; index >= 0; index--) {
    const message = requestMessages[index];
    if (message?.role !== 'user' || typeof message.content !== 'string') continue;
    for (const line of message.content.split(/\r?\n/u)) {
      if (!line.includes('"schema":"agentcode-skill-invocation-v1"')) continue;
      const candidate = JSON.parse(line);
      if (candidate.schema === 'agentcode-skill-invocation-v1') return candidate;
    }
  }
  return undefined;
}

function system(body) {
  return messages(body).find((message) => message?.role === 'system')?.content ?? '';
}

function toolNames(body) {
  return (Array.isArray(body.tools) ? body.tools : [])
    .map((tool) => tool?.function?.name)
    .filter((name) => typeof name === 'string');
}

function activePackages(body) {
  const packages = new Map();
  for (const line of String(system(body)).split(/\r?\n/u)) {
    if (!line.startsWith('{') || !line.includes('"packageHash"')) continue;
    try {
      const candidate = JSON.parse(line);
      if (
        typeof candidate.name === 'string' &&
        typeof candidate.packageHash === 'string' &&
        typeof candidate.instructions === 'string'
      ) {
        packages.set(candidate.name, candidate);
      }
    } catch {
      // Non-Skill JSON in the system prompt is irrelevant to this assertion.
    }
  }
  return packages;
}

const commitRequests = bodies.filter((body) => binding(body)?.name === 'commit');
const oldPinRequests = bodies.filter((body) => {
  const current = binding(body);
  return current?.name === 'pin' && current.bindings?.arguments === 'old-run';
});
const newPinRequests = bodies.filter((body) => {
  const current = binding(body);
  return current?.name === 'pin' && current.bindings?.arguments === 'new-run';
});
const firstChildRequests = bodies.filter((body) => {
  const current = binding(body);
  return current?.name === 'test' && current.bindings?.arguments === 'first-child';
});
const stopChildRequests = bodies.filter((body) => {
  const current = binding(body);
  return current?.name === 'test' && current.bindings?.arguments === 'stop-child';
});
const queuedChildRequests = bodies.filter((body) => {
  const current = binding(body);
  return current?.name === 'test' && current.bindings?.arguments === 'queued-child';
});
const recoverRecord = records.find((record) => {
  const current = binding(record.body);
  return current?.name === 'recover' && current.bindings?.arguments === 'repaired';
});
const newSkillRecord = records.find((record) => {
  const current = binding(record.body);
  return current?.name === 'newskill' && current.bindings?.arguments === 'created';
});
if (commitRequests.length < 1) throw new Error('missing /commit provider request');
if (oldPinRequests.length < 2) throw new Error('old /pin run did not execute multiple iterations');
if (newPinRequests.length < 1) throw new Error('missing next-run /pin provider request');
if (firstChildRequests.length < 2) throw new Error('first isolated child did not complete its tool iteration');
if (stopChildRequests.length !== 1) throw new Error('stopped isolated child advanced after Stop');
if (queuedChildRequests.length < 2) throw new Error('resumed queued child did not complete its tool iteration');
if (!recoverRecord || !newSkillRecord) throw new Error('polling-only short commands did not reach the Provider');

const commitBinding = binding(commitRequests[0]);
const oldBinding = binding(oldPinRequests[0]);
const newBinding = binding(newPinRequests[0]);
if (!commitBinding || !oldBinding || !newBinding) throw new Error('missing structured Skill invocation binding');
if (new Set(oldPinRequests.map((body) => binding(body)?.packageHash)).size !== 1) {
  throw new Error('old /pin iterations changed packageHash within one run');
}
if (!oldPinRequests.every((body) => system(body).includes('PIN_OLD_SOP') && !system(body).includes('PIN_NEW_SOP'))) {
  throw new Error('old /pin iterations did not keep the pinned SOP');
}
if (!oldPinRequests.some((body) => JSON.stringify(messages(body)).includes('stale_skill_resource'))) {
  throw new Error('changed pinned resource was not rejected as stale');
}
if (newBinding.packageHash === oldBinding.packageHash) {
  throw new Error('next /pin run did not adopt a new packageHash');
}
if (!newPinRequests.every((body) => system(body).includes('PIN_NEW_SOP') && !system(body).includes('PIN_OLD_SOP'))) {
  throw new Error('next /pin run did not use only the updated SOP');
}
if (!system(recoverRecord.body).includes('RECOVER_VALID_SOP')) {
  throw new Error('repaired polling-only Skill did not publish its valid SOP');
}
if (!system(newSkillRecord.body).includes('NEW_POLLING_SKILL_SOP')) {
  throw new Error('root polling did not publish the newly created Skill package');
}
// Candidate watches are rebuilt only after the catalog rescan has accepted the package.
function candidateRegistrationAt(name, writtenAt) {
  const marker = `/.agentcode/skills/${name}`;
  return watchRecords
    .filter((record) => {
      const normalizedPath = String(record.path ?? '').replaceAll('\\', '/').toLowerCase();
      return record.event === 'watch-registration' && record.at >= writtenAt && normalizedPath.includes(marker);
    })
    .map((record) => record.at)
    .sort((left, right) => left - right)[0];
}

const recoverWrittenAt = Number(process.argv[4]);
const newSkillWrittenAt = Number(process.argv[5]);
const recoverPublishedAt = candidateRegistrationAt('recover', recoverWrittenAt);
const newSkillPublishedAt = candidateRegistrationAt('newskill', newSkillWrittenAt);
const recoverElapsedMs = recoverPublishedAt - recoverWrittenAt;
const newSkillElapsedMs = newSkillPublishedAt - newSkillWrittenAt;
if (!Number.isFinite(recoverElapsedMs) || recoverElapsedMs < 0) {
  throw new Error('repaired Skill watch registration evidence was missing or preceded the write');
}
if (!Number.isFinite(newSkillElapsedMs) || newSkillElapsedMs < 0) {
  throw new Error('new package watch registration evidence was missing or preceded the write');
}
if (recoverRecord.createdAt < recoverPublishedAt || newSkillRecord.createdAt < newSkillPublishedAt) {
  throw new Error('polling-only Skill reached the Provider before its catalog reload evidence');
}

const unionTools = new Set(toolNames(oldPinRequests[0]));
for (const required of [
  'activate_skill',
  'read_skill_resource',
  'read_file',
  'glob_files',
  'search_code',
  'run_command',
]) {
  if (!unionTools.has(required)) throw new Error(`shared Skill tool union omitted ${required}`);
}
for (const forbidden of ['write_file', 'edit_file']) {
  if (unionTools.has(forbidden)) throw new Error(`shared Skill tool union exposed ${forbidden}`);
}

const resumed = bodies.find((body) => {
  const last = messages(body).at(-1);
  return last?.role === 'user' && typeof last.content === 'string' && last.content.endsWith('after resume');
});
if (!resumed) throw new Error('missing post-resume provider request');
const resumedPackages = activePackages(resumed);
if (resumedPackages.get('commit')?.packageHash !== commitBinding.packageHash) {
  throw new Error('commit packageHash changed across restart/resume');
}
if (resumedPackages.get('pin')?.packageHash !== newBinding.packageHash) {
  throw new Error('pin packageHash changed across restart/resume');
}

const firstChildBinding = binding(firstChildRequests[0]);
const stopChildBinding = binding(stopChildRequests[0]);
const queuedChildBinding = binding(queuedChildRequests[0]);
if (!firstChildBinding || !stopChildBinding || !queuedChildBinding) {
  throw new Error('isolated child request omitted its invocation binding');
}
if (new Set([
  firstChildBinding.packageHash,
  stopChildBinding.packageHash,
  queuedChildBinding.packageHash,
]).size !== 1) {
  throw new Error('queued isolated child did not execute with the current actual packageHash');
}
if (!firstChildRequests.some((body) => JSON.stringify(messages(body)).includes('TASK18_TOOL_OK'))) {
  throw new Error('approved isolated child command result did not reach the next iteration');
}
if (stopChildRequests.some((body) => JSON.stringify(messages(body)).includes('TASK18_TOOL_OK'))) {
  throw new Error('stopped isolated child executed its delayed command');
}
const childTools = new Set(toolNames(firstChildRequests[0]));
for (const required of [
  'activate_skill',
  'read_skill_resource',
  'read_file',
  'glob_files',
  'search_code',
  'run_command',
]) {
  if (!childTools.has(required)) throw new Error(`isolated child tool scope omitted ${required}`);
}
NODE
then
  fail 'structured shared Skill request evidence was invalid'
fi

FINAL_PANE="$(capture_pane)"
if has_sentinel_leak "$FINAL_PANE"; then
  fail 'sentinel API key leaked into terminal output'
fi

if [[ -s "$PANE_LOG" ]] && has_sentinel_leak "$(<"$PANE_LOG")"; then
  fail 'sentinel API key leaked into tmux pane log'
fi

if [[ -s "$MOCK_STDOUT" ]] && has_sentinel_leak "$(<"$MOCK_STDOUT")"; then
  fail 'sentinel API key leaked into mock SSE stdout'
fi

if [[ -s "$MOCK_STDERR" ]] && has_sentinel_leak "$(<"$MOCK_STDERR")"; then
  fail 'sentinel API key leaked into mock SSE stderr'
fi

if [[ -s "$MOCK_REQUEST_LOG" ]] && has_sentinel_leak "$(<"$MOCK_REQUEST_LOG")"; then
  fail 'sentinel API key leaked into mock SSE request log'
fi

printf 'tmux E2E smoke passed.\n'
