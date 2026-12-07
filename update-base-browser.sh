#!/bin/sh
set -eu

BASE_BROWSER="$HOME/proj/tor-browser"
CENO_BROWSER="$HOME/proj/ceno-desktop"

BASE=base-browser-153.9.0esr-16.0-1-build1
OLD=ceno-browser-153.7.0esr-0.1.11
NEW=ceno-browser-153.9.0esr-0.2.0

IMPORT_MESSAGE="Squashed history of $BASE. For full history see https://gitlab.torproject.org/tpo/applications/tor-browser/-/tags/$BASE"

if ! git -C "$BASE_BROWSER" diff --quiet ||
   ! git -C "$BASE_BROWSER" diff --cached --quiet ||
   ! git -C "$CENO_BROWSER" diff --quiet ||
   ! git -C "$CENO_BROWSER" diff --cached --quiet; then
  echo "error: uncommited tracked changes found" >&2
  exit 1
fi

# Verify old branch exists
git -C "$CENO_BROWSER" rev-parse --verify "refs/heads/$OLD" > /dev/null

if git -C "$BASE_BROWSER" show-ref --verify --quiet "refs/heads/$BASE"; then
  echo "error $BASE branch already exists in $BASE_BROWSER" >&2
  exit 1
fi

if git -C "$CENO_BROWSER" show-ref --verify --quiet "refs/heads/$BASE"; then
  echo "error $BASE branch already exists in $CENO_BROWSER" >&2
  exit 1
fi

if git -C "$CENO_BROWSER" show-ref --verify --quiet "refs/heads/$NEW"; then
  echo "error $NEW branch already exists in $CENO_BROWSER" >&2
  exit 1
fi

if [ "$(git -C "$CENO_BROWSER" rev-list --count --max-parents=0 "$OLD")" -ne 1 ]; then
  echo "error: $OLD is supposed to have exactly one root commit" >&2
  exit 1
fi

cd "$BASE_BROWSER"

git fetch --tags
git switch --detach "refs/tags/$BASE"

BASE_TREE=$(git rev-parse "refs/tags/${BASE}^{tree}")
SQUASHED_COMMIT=$(
  git commit-tree "$BASE_TREE" -m "$IMPORT_MESSAGE"
)

git branch "$BASE" "$SQUASHED_COMMIT"
cd "$CENO_BROWSER"

git fetch "$BASE_BROWSER" \
  "refs/tags/$BASE:refs/tags/$BASE" \
  "refs/heads/$BASE:refs/heads/$BASE"

if [ "$(git rev-list --count "refs/heads/$BASE")" -ne 1 ]; then
  echo "error: imported base branch needs to have exactly one commit" >&2
  exit 1
fi

IMPORTED_TREE=$(git rev-parse "refs/heads/${BASE}^{tree}")

if [ "$IMPORTED_TREE" != "$BASE_TREE" ]; then
  echo "error: imported base tree differs from original base browser tag" >&2
  exit 1
fi

git switch "$BASE"
git switch -c "$NEW"

OLD_ROOT=$(git rev-list --max-parents=0 "$OLD")

echo "Skipping old base-browser commit: $OLD_ROOT"
echo "Commits to apply:"
git log --reverse --oneline "$OLD_ROOT..$OLD"

git cherry-pick "$OLD_ROOT..$OLD"

git submodule sync --recursive
git submodule update --init --recursive

echo ""
echo "Created base branch: $BASE"
echo "Created Ceno branch: $NEW"
echo "Base commit:         $SQUASHED_COMMIT"
echo ""
git status --short --branch

