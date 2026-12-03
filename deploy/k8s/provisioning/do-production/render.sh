#!/usr/bin/env bash
#
# render.sh: print the production manifests, after checking settings.env.
#
#   ./deploy/k8s/provisioning/do-production/render.sh
#   ./deploy/k8s/provisioning/do-production/render.sh | kubectl --context=<cluster> diff -f -
#   ./deploy/k8s/provisioning/do-production/render.sh | kubectl --context=<cluster> apply -f -
#
# kubectl stops by itself when settings.env or one of its names is missing.
# This script also stops on a name that is empty, not well formed, or still
# the example's. It prints nothing then, so a pipe into kubectl applies
# nothing. It contacts no cluster.

set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SETTINGS="$DIR/settings.env"

fail() { echo "render.sh: $*" >&2; exit 1; }

[ -f "$SETTINGS" ] || fail "there is no $SETTINGS. Copy settings.env.example to it and fill in every name."

NAMES='NAMESPACE HOST ISSUER_NAME ISSUER_KIND IMAGE_DIGEST'
LABEL='[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?'

# The value of a name, as kubectl reads the file: everything after the first =.
value_of() { sed -n "s/^$1=//p" "$SETTINGS"; }

while IFS= read -r line; do
    case "$line" in ''|'#'*) continue ;; esac
    name="${line%%=*}"
    case " $NAMES " in
        *" $name "*) ;;
        *) fail "settings.env has a line that is not one of: $NAMES" ;;
    esac
done < "$SETTINGS"

for name in $NAMES; do
    [ "$(grep -c "^$name=" "$SETTINGS" || true)" = 1 ] || fail "settings.env must set $name once."
done

[[ "$(value_of NAMESPACE)" =~ ^$LABEL$ ]] || fail "NAMESPACE is not a namespace name."
HOST="$(value_of HOST)"
[[ "$HOST" =~ ^($LABEL\.)+[a-z]{2,}$ ]] || fail "HOST is not a host name in lower case."
case "$HOST" in
    *.example|*.test|*.invalid|*.localhost|example.com|*.example.com|example.net|*.example.net|example.org|*.example.org)
        fail "HOST is still an example name." ;;
esac
[[ "$(value_of ISSUER_NAME)" =~ ^$LABEL(\.$LABEL)*$ ]] || fail "ISSUER_NAME is not an issuer name."
case "$(value_of ISSUER_KIND)" in
    ClusterIssuer|Issuer) ;;
    *) fail "ISSUER_KIND must be ClusterIssuer or Issuer." ;;
esac
DIGEST="$(value_of IMAGE_DIGEST)"
[[ "$DIGEST" =~ ^sha256:[0-9a-f]{64}$ ]] || fail "IMAGE_DIGEST must be sha256: and 64 hex digits. A tag is not taken."
HEX="${DIGEST#sha256:}"
# One digit 64 times is the example, not a build.
[ -n "${HEX//${HEX:0:1}/}" ] || fail "IMAGE_DIGEST is still the example's."

exec kubectl kustomize "$DIR"
