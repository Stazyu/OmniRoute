#!/usr/bin/env bash
# Tarik perubahan upstream (commit yang sudah di-merge ATAU PR yang belum di-merge)
# ke branch `next` di fork ini.
#
# Kenapa ada: `next` = upstream/release/vX.Y.Z terbaru + patch lokal yang belum
# di-merge. Jadi menjaga `next` tetap segar butuh dua hal yang berbeda:
#
#   commit <sha>   → cherry-pick -x  (satu commit upstream yang sudah ada di
#                                    release branch, mis. fix yang di-backport)
#   pr <nomor>     → PR yang BELUM di-merge: fetch refs/pull/<N>/head lalu
#                    cherry-pick -x setiap commit-nya (bukan merge, supaya
#                    riwayat `next` tetap linear dan tidak menyeret merge commit
#                    yang menunjuk parent di luar branch ini)
#
# Kalau commit/PR itu ternyata SUDAH ada di `next` (merge-base ancestor, atau
# patch-id sama setelah di-cherry-pick), perintahnya di-skip dengan pesan —
# jadi aman dijalankan berulang.
#
# Uso:
#   scripts/dev/next-pull-upstream.sh pr 22716 22715
#   scripts/dev/next-pull-upstream.sh commit 68b36bec98
#   scripts/dev/next-pull-upstream.sh pull          # sinkron ke upstream terbaru
#   scripts/dev/next-pull-upstream.sh status
#
# Env:
#   UPSTREAM_REMOTE   default `upstream`
#   NEXT_BRANCH       default `next`
#   NEXT_DRY_RUN=1    cetak rencana, tidak mengubah apa pun

set -euo pipefail

UPSTREAM_REMOTE="${UPSTREAM_REMOTE:-upstream}"
NEXT_BRANCH="${NEXT_BRANCH:-next}"
RELEASE_REF="refs/remotes/${UPSTREAM_REMOTE}/release"

usage() {
  sed -n '/^# Uso:/,/^#   NEXT_DRY_RUN/p' "$0" | sed 's/^# \{0,1\}//'
  exit 1
}

die() {
  echo "error: $*" >&2
  exit 1
}

on_next_branch() {
  local current
  current=$(git rev-parse --abbrev-ref HEAD)
  [ "$current" = "$NEXT_BRANCH" ] || die "jalankan di branch $NEXT_BRANCH (sekarang: $current)"
}

# Release channel aktif di upstream: release/* dengan semver tertinggi.
resolve_release() {
  git ls-remote --heads "$UPSTREAM_REMOTE" 'refs/heads/release/*' 2>/dev/null \
    | sed 's#.*refs/heads/##' | sort -V | tail -1
}

is_ancestor() {
  git merge-base --is-ancestor "$1" HEAD 2>/dev/null
}

# Sudah di-cherry-pick sebelumnya? (patch-id sama, commit asli bukan ancestor)
already_cherry_picked() {
  git cherry HEAD "$1" 2>/dev/null | grep -q '^- '
}

sync_to_upstream() {
  local release
  release=$(resolve_release)
  [ -n "$release" ] || die "tidak menemukan branch release/* di remote $UPSTREAM_REMOTE"
  echo "== upstream terbaru: $release"
  git fetch "$UPSTREAM_REMOTE" "refs/heads/$release:refs/remotes/$UPSTREAM_REMOTE/$release" --quiet
  local base="refs/remotes/$UPSTREAM_REMOTE/$release" behind ahead
  behind=$(git rev-list --count "HEAD..$base")
  ahead=$(git rev-list --count "$base..HEAD")
  echo "   next: ahead $ahead, behind $behind"
  if [ "$behind" -eq 0 ]; then
    echo "   sudah paling baru — tidak ada yang ditarik."
    return 0
  fi
  if [ "${NEXT_DRY_RUN:-0}" = "1" ]; then
    echo "   [dry-run] git rebase $base"
    git log --oneline "HEAD..$base" | head -20
    return 0
  fi
  # Rebase, bukan merge: `next` tetap satu garis lurus supaya PR ke upstream
  # bersih. Konflik di sini berarti patch lokal menyentuh file yang berubah di
  # upstream — selesaikan manual lalu `git rebase --continue`.
  git rebase "$base"
  echo "   rebase selesai — jalankan test fokus sebelum push."
}

pull_pr() {
  local pr="$1"
  local ref="refs/remotes/${UPSTREAM_REMOTE}/pr/${pr}"
  git fetch "$UPSTREAM_REMOTE" "refs/pull/${pr}/head:${ref}" --quiet \
    || die "PR #$pr tidak bisa di-fetch (nomor salah atau PR dari fork yang sudah dihapus?)"
  local head
  head=$(git rev-parse --short "$ref")
  if is_ancestor "$ref"; then
    echo "PR #$pr ($head): sudah ada di $NEXT_BRANCH — skip."
    return 0
  fi
  # Hanya commit yang belum masuk upstream yang perlu di-cherry-pick; commit
  # di dalam PR yang sudah ikut release tidak boleh diduplikasi.
  local base
  base=$(git merge-base "$ref" "refs/remotes/${UPSTREAM_REMOTE}/$(resolve_release)")
  local commits
  commits=$(git rev-list --reverse "$base..$ref")
  [ -n "$commits" ] || { echo "PR #$pr ($head): tidak ada commit baru — skip."; return 0; }
  echo "== PR #$pr ($head): $(echo "$commits" | wc -l | tr -d ' ') commit"
  local c
  for c in $commits; do
    echo "   $(git log -1 --format='%h %s' "$c")"
    if already_cherry_picked "$c"; then
      echo "     ↳ patch sudah diterapkan di $NEXT_BRANCH — skip."
      continue
    fi
    if [ "${NEXT_DRY_RUN:-0}" = "1" ]; then
      echo "     ↳ [dry-run] git cherry-pick -x $c"
      continue
    fi
    git cherry-pick -x "$c"
  done
}

pull_commit() {
  local sha="$1"
  local full
  full=$(git rev-parse "$sha")
  if is_ancestor "$sha"; then
    echo "commit $sha: sudah ada di $NEXT_BRANCH — skip."
    return 0
  fi
  if already_cherry_picked "$full"; then
    echo "commit $sha: patch sudah diterapkan di $NEXT_BRANCH — skip."
    return 0
  fi
  echo "== commit $sha: $(git log -1 --format='%s' "$full")"
  if [ "${NEXT_DRY_RUN:-0}" = "1" ]; then
    echo "   [dry-run] git cherry-pick -x $full"
    return 0
  fi
  git cherry-pick -x "$full"
}

status() {
  local release
  release=$(resolve_release)
  local base="refs/remotes/$UPSTREAM_REMOTE/$release"
  echo "branch        : $(git rev-parse --abbrev-ref HEAD)"
  echo "upstream      : $UPSTREAM_REMOTE/$release"
  echo "ahead/behind  : $(git rev-list --count "$base..HEAD") / $(git rev-list --count "HEAD..$base")"
  echo "patch lokal   :"
  git log --oneline --no-merges "$base..HEAD" | sed 's/^/  /'
}

[ $# -ge 1 ] || usage
cmd=$1
shift

case "$cmd" in
  pull)
    on_next_branch
    sync_to_upstream
    ;;
  pr)
    on_next_branch
    [ $# -ge 1 ] || usage
    for n in "$@"; do pull_pr "$n"; done
    ;;
  commit)
    on_next_branch
    [ $# -ge 1 ] || usage
    for n in "$@"; do pull_commit "$n"; done
    ;;
  status)
    status
    ;;
  -h | --help | help)
    usage
    ;;
  *)
    die "perintah tidak dikenal: $cmd"
    ;;
esac
