#!/usr/bin/env bash
# Build dist-site/ and upload it to Cloudflare Pages (project htmltoepubconverter).
#
#   scripts/deploy.sh            production (branch main: htmltoepubconverter.com)
#   scripts/deploy.sh my-test    preview at https://my-test.htmltoepubconverter.pages.dev
#
# Reads CF_ACCOUNT_TOKEN (an account API token with Cloudflare Pages edit
# access) and CF_ACCOUNT_ID from .env, which is never committed. The token is
# passed to wrangler through the environment and never printed.
set -euo pipefail
cd "$(dirname "$0")/.."

BRANCH="${1:-main}"
PROJECT="htmltoepubconverter"
WRANGLER="wrangler@4.171.0"

env_value() {
  # A missing variable is not an error (grep would stop the script under set -e).
  { grep -E "^$1=" .env 2>/dev/null || true; } | head -1 | cut -d= -f2- | tr -d '\r' | sed -E "s/^['\"]//; s/['\"]$//"
}

TOKEN="$(env_value CF_ACCOUNT_TOKEN)"
ACCOUNT_ID="$(env_value CF_ACCOUNT_ID)"
for name in CF_ACCOUNT_TOKEN CF_ACCOUNT_ID; do
  if [ -z "$(env_value "$name")" ]; then
    echo "deploy: $name is missing from .env" >&2
    exit 1
  fi
done

node scripts/build-dist.mjs

echo "deploy: uploading dist-site to $PROJECT (branch $BRANCH)"
CLOUDFLARE_API_TOKEN="$TOKEN" \
CLOUDFLARE_ACCOUNT_ID="$ACCOUNT_ID" \
WRANGLER_SEND_METRICS=false \
  npx --yes "$WRANGLER" pages deploy dist-site \
    --project-name "$PROJECT" \
    --branch "$BRANCH" \
    --commit-dirty=true
