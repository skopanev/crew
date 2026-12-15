#!/usr/bin/env bash
# Land a clean, reviewed candidate using native hooks and a normal push.
# Refuse a diverged target; confirm that the remote contains the candidate.
set -euo pipefail
usage() { echo 'land.sh <target-branch>'; }
[[ $# -eq 1 && "$1" != -h && "$1" != --help ]] || { usage; exit 2; }
target="$1"
budget_check() {
  if [ -n "${LANE_LANDING_DEADLINE:-}" ]; then
    reserve="${PUBLISH_RESERVE_SECONDS:-240}"
    [[ "$LANE_LANDING_DEADLINE" =~ ^[0-9]+$ && "$reserve" =~ ^[0-9]+$ ]] || exit 2
    if [ "$((LANE_LANDING_DEADLINE - $(date +%s)))" -lt "$reserve" ]; then
      echo 'PUBLISH_BUDGET_LOW: not enough workflow time remains for publication and completion' >&2
      exit 76
    fi
  fi
}
budget_check
[[ "$target" =~ ^[A-Za-z0-9][A-Za-z0-9._/-]*$ ]] || { echo "lane-push: недопустимая ветка: $target" >&2; exit 2; }

git rev-parse --git-dir >/dev/null 2>&1 || { echo 'lane-push: не репозиторий' >&2; exit 2; }
[[ -z "$(git status --porcelain)" ]] || {
  echo 'lane-push: рабочее дерево грязное — сначала сохрани работу, пуш незакоммиченного не бывает' >&2; exit 2; }

sha="$(git rev-parse HEAD)"
bun run "$(dirname "${BASH_SOURCE[0]}")/gates.mjs" verify
git_errors="$(mktemp)" || { echo 'lane-push: PUSH_FAILED: cannot capture Git stderr' >&2; exit 5; }
trap 'rm -f -- "$git_errors" || true' EXIT
read_target() {
  local delay started output read_rc attempt=0
  for delay in 0 2 5; do
    [[ "$delay" -eq 0 ]] || sleep "$delay"
    attempt=$((attempt + 1))
    started=$SECONDS
    read_rc=0
    output="$(LC_ALL=C timeout --kill-after=2s 15s git ls-remote origin "refs/heads/$target" 2>"$git_errors")" || read_rc=$?
    printf 'lane-push: git ls-remote origin refs/heads/%s attempt=%s/3 rc=%s elapsed=%ss\n' \
      "$target" "$attempt" "$read_rc" "$((SECONDS - started))" >&2
    cat "$git_errors" >&2
    if [[ "$read_rc" -eq 0 ]]; then
      printf '%s\n' "$output" | awk '{print $1}' | head -1
      return 0
    fi
  done
  return "$read_rc"
}
before="$(read_target)" || {
  echo 'lane-push: PUSH_FAILED: target read failed before publication; reviewed candidate preserved' >&2; exit 5; }
echo "lane-push: HEAD=$sha target=$target before=${before:-<ветки нет>}"
# A no-new-red proof holds only for the exact target that its red baseline checked.
if [[ "${NO_NEW_RED:-}" == last && ! -e "${MEDULLA_RUN_DIR:-}/artifacts/gates/current.json" ]]; then
  checked_base="$(bun run "$(dirname "${BASH_SOURCE[0]}")/no-new-red.mjs" base "$MEDULLA_RUN_DIR/artifacts/gates/no-new-red.json")"
  [[ -n "$before" && "$before" == "$checked_base" ]] || {
    echo "lane-push: target $target is not the checked red baseline $checked_base" >&2; exit 3; }
fi

if [[ -n "$before" ]] && ! git merge-base --is-ancestor "$before" "$sha" 2>/dev/null; then
  echo "lane-push: ОТКАЗ — вершина $target ушла на $before, её нет в истории кандидата." >&2
  echo "           Сделай ребейз на неё в этом же воркtree и вызови снова." >&2
  exit 3
fi

# Target delivery records the pre-push tip for afterLand. Branch delivery keeps the
# source base, so an unpublished candidate can retain its checked scope for a retry.
if [[ "${DELIVERY:-}" != branch ]]; then printf '%s\n' "$before" > .git/lane-base; fi
if [[ "${DELIVERY:-}" != requirement && -n "${JOPPA_READER_COMMAND_JSON:-}${REQUIREMENT_READER_FILE:-}" ]]; then
  rc=0
  timeout --kill-after=5s 60s node "$(dirname "${BASH_SOURCE[0]}")/requirement-current.mjs" --tasks || rc=$?
  case "$rc" in 0) ;; 75|124) exit 75 ;; *) exit 1 ;; esac
fi
budget_check
# A delivery branch that already holds this candidate was published by an earlier push. Git would update no ref and
# run the push hook with empty input, which the App hook refuses. Report the publication.
if [[ "${DELIVERY:-}" == branch && "$before" == "$sha" ]]; then
  echo "lane-push: target $target already holds $sha; no push"
  echo "lane-push: OK $target -> $sha"
  exit 0
fi
delays=(0)
if [[ "${DELIVERY:-}" == branch ]]; then
  delays=(0 5 15 30)
  push_errors="$(mktemp)" || { echo 'lane-push: PUSH_FAILED: cannot capture Git stderr' >&2; exit 5; }
  trap 'rm -f -- "$git_errors" "$push_errors" || true' EXIT
fi
for delay in "${delays[@]}"; do
  if [[ "$delay" -gt 0 ]]; then
    sleep "$delay"
    # A lost reply can hide a push that landed. Read the branch before the next push: a repeated push with nothing
    # to update would run the push hook with empty input. A failed read keeps the retry.
    if [[ "${DELIVERY:-}" == branch ]]; then
      now="$(read_target)" || {
        echo 'lane-push: publication cannot be read after a push attempt; inspect target ancestry' >&2; exit 4; }
    fi
    if [[ "${DELIVERY:-}" == branch && "$now" == "$sha" ]]; then
      echo "lane-push: target $target already holds $sha; no push"
      echo "lane-push: OK $target -> $sha"
      exit 0
    fi
  fi
  budget_check
  if [ -n "${LAUNCH_CLAIM_FILE:-}" ]; then
    bun run "$(dirname "${BASH_SOURCE[0]}")/ready-branch.mjs" check "$target"
  fi
  rc=0
  started=$SECONDS
  if [[ "${DELIVERY:-}" == branch ]]; then
    push_output="$(LC_ALL=C timeout --kill-after=5s 60s git push --porcelain origin "$sha:refs/heads/$target" 2>"$push_errors")" || rc=$?
    cat "$push_errors" >&2
  else
    push_output="$(LC_ALL=C timeout --kill-after=5s 60s git push --porcelain origin "$sha:refs/heads/$target" 2>&1)" || rc=$?
  fi
  printf 'lane-push: git push origin %s:refs/heads/%s rc=%s elapsed=%ss\n' \
    "$sha" "$target" "$rc" "$((SECONDS - started))" >&2
  printf '%s\n' "$push_output"
  if [[ "$rc" -eq 0 ]]; then
    if [[ "${DELIVERY:-}" == branch ]]; then echo "lane-push: OK $target -> $sha"; exit 0; fi
    break
  fi
  # Only an explicit rejection proves this push did not update the target. A transport error does not.
  if printf '%s\n' "$push_output" | awk -F '\t' -v ref="$sha:refs/heads/$target" '
    $1 == "!" && $2 == ref && $3 ~ /^\[rejected\] \((fetch first|non-fast-forward)\)$/ { found=1 }
    END { exit !found }'; then
    echo 'lane-push: TARGET_MOVED; refresh the candidate and rerun its checks' >&2
    exit 3
  fi
  if printf '%s\n' "$push_output" | awk -F '\t' -v ref="$sha:refs/heads/$target" '
    $1 == "!" && $2 == ref && $3 ~ /^\[remote rejected\] \((incorrect old value provided|failed to update ref)\)$/ { found=1 }
    END { exit !found }'; then
    if [[ "${DELIVERY:-}" == branch ]]; then
      echo 'lane-push: TARGET_MOVED; the server rejected a stale target update' >&2; exit 3
    fi
    moved="$(read_target)" || moved="$before"
    if [[ "$moved" != "$before" ]]; then
      echo 'lane-push: TARGET_MOVED; the server rejected a stale target update' >&2
      exit 3
    fi
  fi
  if [[ "${DELIVERY:-}" == branch ]]; then
    if [[ "$delay" -eq 30 ]]; then
      printf 'lane-push: PUSH_FAILED: %s\n' "$(tail -n 1 "$push_errors")" >&2; exit 5
    fi
  else
    echo 'lane-push: publication outcome is uncertain; inspect target ancestry' >&2; exit 4
  fi
done
# Retry only the confirmation read. The successful push must never repeat here.
after="$(read_target)" || {
  echo 'lane-push: target read failed after publication; inspect target ancestry' >&2; exit 4; }
echo "lane-push: after=$after"
if [[ "$after" != "$sha" ]]; then
  [[ -n "$after" ]] && timeout 60 git fetch --no-write-fetch-head origin "$after" &&
    git merge-base --is-ancestor "$sha" "$after" || {
      echo 'lane-push: remote target does not confirm candidate ancestry; inspect publication' >&2; exit 4; }
fi
echo "lane-push: OK $target -> $sha"
