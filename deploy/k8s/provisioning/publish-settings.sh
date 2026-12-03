#!/usr/bin/env bash
#
# publish-settings.sh: write the provisioning service's own settings Secret.
#
# The service gets a bundle of its own, with only the variables it reads.
# It is made from the same environment file as the API server's bundle
# (.env.<env> at the repo root), so the two cannot drift apart.
#
# Usage, from anywhere in the repo:
#   ./deploy/k8s/provisioning/publish-settings.sh --env=staging
#   ./deploy/k8s/provisioning/publish-settings.sh --env=staging --dry-run
#   ./deploy/k8s/provisioning/publish-settings.sh --env=staging --file=/path/to/.env.staging
#   ./deploy/k8s/provisioning/publish-settings.sh --env=production \
#       --db-user-file=/path/to/provisioning-db-user.env --k8s-context=<cluster>
#
# --db-user-file names a file with two lines, POSTGRES_USER and
# POSTGRES_PASSWORD: the service's own database user. They go into the bundle
# in place of the API server's. Production must give it. Keep the file
# outside the repo.
#
# It writes the Secret `provisioning-secretenv` in the namespace of the
# do-<env> target, on the cluster bound to that environment. No cluster is
# bound to production: name it with --k8s-context=. Every other option is
# passed on to deploy/bundle-secretenv.sh (--yes, --dry-run).
# It prints the names it bundled, never a value.
#
# After it, roll the pod: the Secret is read at start.

set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$DIR/../../.." && pwd)"

# Every variable the service takes from the settings file, by its exact name.
# Nothing else of the file reaches the pod.
#   POSTGRES_HOST, _PORT, _USER, _PASSWORD, _DB   the database
#   POSTGRES_CA, _CERT, _KEY, _RO_SERVER_NAME     its TLS: the server's CA, the
#                                                 client certificate and key,
#                                                 the name on the server's
#                                                 certificate
#   CREDENTIALS_KEY       the phone's admin password is made from it
#   PBX_REGISTRAR_DOMAIN  when a phone names another model, its lines are
#   REGSERVER_REGISTRAR     worked out again and a new line takes this name
#   PBX_RELEASE           which phone system features are on
# Not in the list: NODE_ENV and PROV_* (the manifests set them), DB_FORCE_SYNC
# (the pod runs with it unset), the POSTGRES_POOL_* settings (the pod runs
# with the defaults), and every other line of the file. A database setting
# the service comes to read later must be added here by name.
ONLY='POSTGRES_HOST,POSTGRES_PORT,POSTGRES_USER,POSTGRES_PASSWORD,POSTGRES_DB,POSTGRES_CA,POSTGRES_CERT,POSTGRES_KEY,POSTGRES_RO_SERVER_NAME,CREDENTIALS_KEY,PBX_REGISTRAR_DOMAIN,REGSERVER_REGISTRAR,PBX_RELEASE'

ENVIRONMENT=""
ENV_FILE=""
DB_USER_FILE=""
ARGS=()
while [ $# -gt 0 ]; do
    case "$1" in
        --env=*) ENVIRONMENT="${1#*=}"; shift ;;
        --env)   ENVIRONMENT="${2:-}"; shift 2 ;;
        --file=*) ENV_FILE="${1#*=}"; shift ;;
        --file)   ENV_FILE="${2:-}"; shift 2 ;;
        --db-user-file=*) DB_USER_FILE="${1#*=}"; shift ;;
        --db-user-file)   DB_USER_FILE="${2:-}"; shift 2 ;;
        --target=*|--backend=*|--target|--backend|--only=*|--only|--k8s-secret=*|--k8s-secret|--k8s-namespace=*|--k8s-namespace|--k8s-deployment=*|--k8s-deployment)
            echo "This script sets $1 itself." >&2; exit 2 ;;
        -h|--help) sed -n '2,/^set /p' "$0" | sed -n '/^# /p' | sed 's/^# \{0,1\}//'; exit 0 ;;
        *) ARGS+=("$1"); shift ;;
    esac
done
[ -n "$ENVIRONMENT" ] || { echo "Give --env=<environment>, for example --env=staging." >&2; exit 2; }

TARGET="$DIR/do-$ENVIRONMENT/kustomization.yaml"
[ -f "$TARGET" ] || { echo "No target for '$ENVIRONMENT' (looked for $TARGET)." >&2; exit 2; }
# The namespace the target deploys into, so the Secret lands beside the pod.
NAMESPACE="$(awk '$1 == "namespace:" { print $2; exit }' "$TARGET")"
# A target that takes its names from settings.env has the namespace there.
SETTINGS="$DIR/do-$ENVIRONMENT/settings.env"
if [ -z "$NAMESPACE" ] && [ -f "$SETTINGS" ]; then
    NAMESPACE="$(sed -n 's/^NAMESPACE=//p' "$SETTINGS" | head -1)"
fi
[[ "$NAMESPACE" =~ ^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$ ]] || {
    echo "$TARGET names no namespace, and settings.env beside it does not either." >&2; exit 2; }

if [ "$ENVIRONMENT" = production ] && [ -z "$DB_USER_FILE" ]; then
    echo "Production needs --db-user-file=<path>: the service's own database user. See README.md beside this script." >&2
    exit 2
fi

if [ -n "$DB_USER_FILE" ]; then
    [ -f "$DB_USER_FILE" ] || { echo "No such file: $DB_USER_FILE" >&2; exit 2; }
    # The same default as deploy/bundle-secretenv.sh.
    if [ -z "$ENV_FILE" ]; then
        case "$ENVIRONMENT" in
            dev) ENV_FILE="$REPO_ROOT/.env" ;;
            *)   ENV_FILE="$REPO_ROOT/.env.$ENVIRONMENT" ;;
        esac
    fi
    [ -f "$ENV_FILE" ] || { echo "Env file not found: $ENV_FILE. Pass --file=<path>." >&2; exit 1; }
    [ -d "$REPO_ROOT/node_modules/Odotenv" ] || { echo "--db-user-file needs the repo's node_modules (run yarn install)." >&2; exit 3; }
    # Read both files as the bundler reads them. It prints no value.
    node -e '
        const [root, envFile, userFile] = process.argv.slice(1);
        const fs = require("node:fs");
        const { parse } = require("node:module").createRequire(root + "/")("Odotenv");
        const fail = (message) => { console.error(message); process.exit(2); };
        const own = parse(fs.readFileSync(userFile));
        if (Object.keys(own).sort().join() !== "POSTGRES_PASSWORD,POSTGRES_USER" || !own.POSTGRES_USER || !own.POSTGRES_PASSWORD) {
            fail("The database user file must set POSTGRES_USER and POSTGRES_PASSWORD, and nothing else.");
        }
        if (parse(fs.readFileSync(envFile)).POSTGRES_USER === own.POSTGRES_USER) {
            fail("The database user file names the user of the environment file. The service needs a user of its own.");
        }
        const joined = parse(Buffer.concat([fs.readFileSync(envFile), Buffer.from("\n"), fs.readFileSync(userFile)]));
        if (joined.POSTGRES_USER !== own.POSTGRES_USER || joined.POSTGRES_PASSWORD !== own.POSTGRES_PASSWORD) {
            fail("The two files do not join: check how the environment file ends.");
        }
    ' "$REPO_ROOT" "$ENV_FILE" "$DB_USER_FILE"
    # The bundler reads one file, and a later line of it wins. The copy is
    # private to this user and is removed when the script ends.
    WORK="$(mktemp -d)"
    trap 'rm -rf "$WORK"' EXIT
    trap 'exit 1' INT TERM HUP
    ( umask 077; { cat "$ENV_FILE"; printf '\n'; cat "$DB_USER_FILE"; } > "$WORK/env" )
    echo "Database user: from $DB_USER_FILE, in place of the one in $ENV_FILE."
    ENV_FILE="$WORK/env"
fi
[ -z "$ENV_FILE" ] || ARGS+=("--file=$ENV_FILE")

"$DIR/../../bundle-secretenv.sh" \
    --env="$ENVIRONMENT" \
    --target=k8s \
    --k8s-namespace="$NAMESPACE" \
    --k8s-secret=provisioning-secretenv \
    --k8s-deployment=provisioning \
    --only="$ONLY" \
    ${ARGS[@]+"${ARGS[@]}"}
