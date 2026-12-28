#!/usr/bin/env bash
# Put one UAT account on the Internal plan, or back on its own plan. The user
# must have signed in to the product once, and the plan's limits must be loaded
# (deploy/internal-plan.sql, then a restart).
#
#   scripts/uat/internal-plan.sh user_xxx [grant|revoke]
set -euo pipefail

user_id="${1:?usage: internal-plan.sh <clerk_user_id> [grant|revoke]}"
action="${2:-grant}"
[[ "$user_id" =~ ^user_[A-Za-z0-9]+$ ]] || { echo "invalid Clerk user id" >&2; exit 1; }
case "$action" in
  grant) plan=internal ;;
  revoke) plan= ;;
  *) echo "action must be grant or revoke" >&2; exit 1 ;;
esac

key="${UAT_SSH_KEY:-$HOME/.ssh/id_ed25519_capy_uat}"
host="${UAT_APP_HOST:-root@159.195.250.206}"
project="${UAT_COMPOSE_PROJECT:-capy}"
db=$(ssh -i "$key" -o BatchMode=yes "$host" \
  "docker ps --format '{{.Names}}' --filter label=com.docker.compose.service=db --filter label=com.docker.compose.project=$project | head -1")
[ -n "$db" ] || { echo "no UAT db container running" >&2; exit 1; }

updated=$(ssh -i "$key" -o BatchMode=yes "$host" \
  "docker exec -i $db psql -v ON_ERROR_STOP=1 -v uid=$user_id -v plan=$plan -qtA -U capy -d capy" <<'SQL'
UPDATE users SET plan_override = NULLIF(:'plan', '') WHERE id = :'uid' RETURNING id;
SQL
)
if [[ "$updated" != "$user_id" ]]; then
  echo "no users row for $user_id; sign in to the product once, then re-run" >&2
  exit 1
fi
echo "$user_id: Internal plan $action done"
