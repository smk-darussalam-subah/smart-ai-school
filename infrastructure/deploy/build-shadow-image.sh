#!/usr/bin/env bash
set -euo pipefail

profile=${1:?Expected image profile}
receipts=${2:?Expected receipt output directory}
case "$profile" in
  api)
    dockerfile=apps/api/Dockerfile
    api_url=''
    vapid_public=''
    ;;
  web-staging)
    dockerfile=apps/web/Dockerfile
    api_url=http://smk-staging-api:3001
    vapid_public=${DIIS_SHADOW_STAGE_VAPID_PUBLIC:-}
    ;;
  web-production)
    dockerfile=apps/web/Dockerfile
    api_url=http://api:3001
    vapid_public=${DIIS_SHADOW_PROD_VAPID_PUBLIC:-}
    ;;
  *) printf 'Invalid shadow image profile\n' >&2; exit 2 ;;
esac
if [[ -n "$vapid_public" && ! "$vapid_public" =~ ^B[A-Za-z0-9_-]{86}$ ]]; then
  printf 'Expected an uncompressed P-256 public VAPID key in base64url\n' >&2
  exit 2
fi

revision=$(git rev-parse HEAD)
tree=$(git rev-parse HEAD^{tree})
[[ "$revision" == "${GITHUB_SHA:?Expected workflow checkout SHA}" ]]
[[ -z "$(git status --porcelain --untracked-files=no)" ]]

scratch=$(mktemp -d)
builder="diis-shadow-$profile-${scratch##*.}"
cleanup() {
  docker buildx rm "$builder" >/dev/null 2>&1 || true
  rm -rf -- "$scratch"
}
trap cleanup EXIT
mkdir -p "$scratch/context" "$receipts"
git archive "$revision" | tar -x -C "$scratch/context"
printf '\n**/.env*\n**/.npmrc\n**/.netrc\n' >> "$scratch/context/.dockerignore"

config_args=()
if [[ "$profile" != api ]]; then
  config_args+=(--build-arg "API_URL=$api_url" --build-arg "NEXT_PUBLIC_VAPID_PUBLIC_KEY=$vapid_public")
fi
config_hash=$(printf 'API_URL=%s\nNEXT_PUBLIC_VAPID_PUBLIC_KEY=%s\n' "$api_url" "$vapid_public" | sha256sum)
config_hash=${config_hash%% *}

docker buildx create --name "$builder" --driver docker-container >/dev/null
docker buildx inspect "$builder" --bootstrap >/dev/null
rounds=1
[[ "${DIIS_SHADOW_REPLAY:-false}" != true ]] || rounds=3
for ((round = 1; round <= rounds; round++)); do
  start=$(date +%s)
  docker buildx build --builder "$builder" --platform linux/amd64 --pull \
    --file "$scratch/context/$dockerfile" \
    --label "org.opencontainers.image.revision=$revision" \
    --label "org.diis.source.tree=$tree" \
    --label "org.diis.shadow.profile=$profile" \
    --label "org.diis.shadow.public-config-sha256=$config_hash" \
    --output "type=oci,dest=$scratch/image,tar=false" \
    --metadata-file "$scratch/build.json" --provenance=false --sbom=false \
    "${config_args[@]}" "$scratch/context"
  elapsed=$(( $(date +%s) - start ))
  python3 infrastructure/deploy/read-shadow-image.py \
    "$scratch/image" "$scratch/build.json" "$revision" "$tree" "$profile" \
    "$config_hash" "$round" "$elapsed" "$receipts/$profile-$round.json"
  rm -rf -- "$scratch/image"
done
