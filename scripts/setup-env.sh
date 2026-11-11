#!/usr/bin/env bash
# Creates .env from .env.example with a fresh random password for every
# account, so a new clone can start without editing anything by hand.
#
#   ./scripts/setup-env.sh
#
# - Never overwrites: if .env exists, it stops (your passwords, your data).
# - Passwords are 24 random bytes as hex (openssl rand -hex 24): hex only,
#   because they go inside postgres:// URLs, where symbols need escaping.
# - The file is readable by you only (chmod 600), and .env is git-ignored.
# - New passwords need a new database volume: the roles are created on the
#   volume's first start. For an existing stack: docker compose down -v.
set -euo pipefail
cd "$(dirname "$0")/.."

if [ -e .env ]; then
  echo ".env already exists; leaving it as it is. (To start over: remove it, then docker compose down -v.)"
  exit 1
fi
command -v openssl >/dev/null || { echo "needs openssl"; exit 1; }

umask 077
tmp=$(mktemp .env.XXXXXX)
while IFS= read -r line; do
  if [[ "$line" =~ ^([A-Z_]+_PASSWORD)=change-me ]]; then
    echo "${BASH_REMATCH[1]}=$(openssl rand -hex 24)"
  else
    echo "$line"
  fi
done < .env.example > "$tmp"
if grep -q '=change-me' "$tmp"; then rm -f "$tmp"; echo "a value in .env.example wasn't replaced"; exit 1; fi
mv "$tmp" .env
chmod 600 .env
echo "created .env ($(grep -c '_PASSWORD=' .env) passwords, readable by you only)"
