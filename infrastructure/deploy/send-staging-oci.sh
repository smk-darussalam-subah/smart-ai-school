#!/usr/bin/env bash
set -euo pipefail
umask 077

[[ "${DIIS_HOST:-}" =~ ^[A-Za-z0-9][A-Za-z0-9.:-]{0,252}$ &&
   "${DIIS_HOST_KEY:-}" =~ ^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(256|384|521))[[:blank:]][A-Za-z0-9+/=]+$ &&
   "${DIIS_HOST_FINGERPRINT:-}" =~ ^SHA256:[A-Za-z0-9+/]{43}=?$ &&
   "${DIIS_RECEIPT_SHA:-}" =~ ^[a-f0-9]{64}$ &&
   -n "${DIIS_SSH_KEY:-}" ]] || { echo 'STAGING_OCI_SSH_INVALID_CONFIGURATION' >&2; exit 64; }

case "$#" in
  0)
    payload="$RUNNER_TEMP/diis-approved-oci/pair.bin"
    [[ -f "$payload" && ! -L "$payload" ]] || exit 64
    user=appuser
    remote=diis-staging-oci-receive-v1
    expected="STAGING_OCI_TRANSFER_READY receipt=$DIIS_RECEIPT_SHA"
    ;;
  1)
    [[ "$1" == deploy &&
       "$DIIS_REVISION" =~ ^[a-f0-9]{40}$ &&
       "$DIIS_RUN" =~ ^[1-9][0-9]{0,14}$ &&
       "$DIIS_ATTEMPT" =~ ^[1-9][0-9]{0,3}$ ]] ||
         { echo 'STAGING_OCI_DEPLOY_INVALID_REQUEST' >&2; exit 64; }
    payload=/dev/null
    user=diis-stage-ssh
    remote="diis-staging-oci-deploy-v1 $DIIS_REVISION $DIIS_RUN $DIIS_ATTEMPT $DIIS_RECEIPT_SHA"
    expected=DIIS_STAGING_OCI_DEPLOY_APPLIED
    ;;
  *) exit 64 ;;
esac
scratch=$(mktemp -d "$RUNNER_TEMP/diis-oci-ssh.XXXXXX")
cleanup() {
  rm -f -- "$scratch/receive" "$scratch/known_hosts"
  rmdir -- "$scratch"
}
trap cleanup EXIT
printf '%s\n' "$DIIS_SSH_KEY" > "$scratch/receive"
printf '%s %s\n' "$DIIS_HOST" "$DIIS_HOST_KEY" > "$scratch/known_hosts"
unset DIIS_SSH_KEY
fingerprint=$(ssh-keygen -lf "$scratch/known_hosts" -E sha256)
read -r _ actual _ <<< "$fingerprint"
[[ "$actual" == "$DIIS_HOST_FINGERPRINT" ]] || { echo 'STAGING_OCI_SSH_FINGERPRINT_MISMATCH' >&2; exit 64; }

reply=$(ssh -F /dev/null -T -o BatchMode=yes -o StrictHostKeyChecking=yes -o GlobalKnownHostsFile=/dev/null \
    -o "UserKnownHostsFile=$scratch/known_hosts" -o IdentityAgent=none -o IdentitiesOnly=yes \
    -o ClearAllForwardings=yes -o ConnectTimeout=10 -o ServerAliveInterval=15 -o ServerAliveCountMax=3 \
    -i "$scratch/receive" "$user@$DIIS_HOST" "$remote" < "$payload")
[[ "$reply" == "$expected" ]] ||
    { echo 'STAGING_OCI_SSH_INVALID_RECEIPT' >&2; exit 64; }
