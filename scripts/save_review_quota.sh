#!/usr/bin/env bash
set -euo pipefail

ledger=outputs/gemini-homepage-review/provider-quota.json
if git diff --quiet -- "$ledger"; then
  exit 0
fi
git config user.name 'github-actions[bot]'
git config user.email '41898282+github-actions[bot]@users.noreply.github.com'
git commit --only -m 'Record news review quota usage' -- "$ledger"
git push origin HEAD:main
