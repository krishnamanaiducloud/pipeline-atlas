#!/bin/sh
set -eu

chart_package=${1:?usage: publish-chart-oci.sh CHART_PACKAGE [OCI_REPOSITORY]}
oci_repository=${2:-oci://registry-1.docker.io/mohankrishna999}
: "${VERSION:?set the reviewed version}" "${IMAGE_DIGEST:?set the reviewed image manifest digest}" "${CHART_DIGEST:?set the reviewed chart manifest digest}"
[ "$oci_repository" = oci://registry-1.docker.io/mohankrishna999 ] || exit 1
[ "$(basename "$chart_package")" = "pipeline-atlas-helm-$VERSION.tgz" ] || exit 1
signer=$(dirname "$0")/sign_release.py
python3 "$signer" --preflight "$VERSION" "$IMAGE_DIGEST" "$CHART_DIGEST"
tags=$(oras repo tags registry-1.docker.io/mohankrishna999/pipeline-atlas-helm)
if printf '%s\n' "$tags" | grep -Fxq -- "$VERSION"; then
  echo "Refusing to overwrite an existing chart" >&2
  exit 1
fi
docker_config=${DOCKER_CONFIG:-/root/.docker}/config.json

if [ ! -f "$docker_config" ]; then
  echo "Docker authentication file not found: $docker_config" >&2
  exit 1
fi

# Reuse the already-authenticated Docker credential without printing it.
auth=$(jq -r '.auths | to_entries[] | select(.key | contains("docker.io")) | .value.auth // empty' "$docker_config" | head -n 1)
if [ -z "$auth" ]; then
  echo "No Docker Hub auth token found in $docker_config" >&2
  exit 1
fi

decoded=$(printf '%s' "$auth" | base64 -d)
username=${decoded%%:*}
password=${decoded#*:}
printf '%s' "$password" | helm registry login registry-1.docker.io --username "$username" --password-stdin
helm push "$chart_package" "$oci_repository"
exec python3 "$signer" "$VERSION" "$IMAGE_DIGEST" "$CHART_DIGEST"
