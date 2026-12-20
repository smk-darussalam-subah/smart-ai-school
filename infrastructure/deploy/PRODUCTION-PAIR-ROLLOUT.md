# Production Web and API pair rollout

The `main` workflow uses the same controller as staging with a separate production profile. Production keeps `smk-web` and `smk-api` as stable ingress aliases. The standalone gate owns the aliases after initial commissioning. The application pairs use name-scoped projects and private Docker networking, with no published host ports. The report export volume is reused as an external volume. Retained Web services have no report export mount and make authenticated reads through the gate's GET/HEAD-only API bridge.

## Before the first run

- Use the usual protected main deployment and host-wide deploy lock. Verify the reviewed commit and tree, the prior runtime image IDs, absence of active or opening exam windows, the offsite recovery checkpoint, and available disk and memory.
- An authorized root operator installs the reviewed `infrastructure/systemd/diis-appointment-due-activation.sh` at `/usr/local/bin/diis-appointment-due-activation.sh`. Verify the checksum in `infrastructure/systemd/diis-appointment-automation.sha256`. Keep the previous file as a root-owned backup. Validate the reviewed copy with `bash -n` and use an atomic install on the same filesystem. The systemd unit and timer stay enabled.
- When the timer selects the production API, it takes a shared deploy lock and resolves the current admission marker to the pinned Compose project and container. An explicit non-production container remains available for existing commissioning checks. The deployment workflow checks the installed script byte for byte before initial commissioning or a normal rollout.

## Initial admission and rollback

Initial commissioning clones the two running legacy images into slot `l`, keeps the legacy export volume, and first opens admission to the same old code. The original containers remain pinned for bootstrap recovery. The controller then prepares the release pair. It holds admission before stopping Web and API, verifies the new API and Web, opens the gate, and verifies the shared ingress. No Prisma migration is applied by an app-only transition. The ledger in the intended production database must already match the reviewed migration tree.

While the legacy pair serves, it accepts its own untagged actions. Once a versioned pair serves, an untagged Server Action or RPP write is refused with HTTP 409. Untagged RSC can read from the retained legacy Web during the retention window. Untagged immutable assets first use the current Web and may fall back to the retained legacy Web on a 404. Requests tagged with a retained deployment ID select the matching Web for RSC/static GET/HEAD. Old Server Actions and version-tagged writes are rejected before reaching an upstream API. Version IDs select compatible builds and do not replace user authentication or permission checks.

The legacy bootstrap can be recovered using the exact private journal while the controller holds the host-wide deploy lock.

    python3 -B infrastructure/deploy/production-pair-bootstrap.py recover

The steady-state rollout can be recovered or rolled back with the same controller lock. Confirm the pinned target and the migration tree first.

    python3 -B infrastructure/deploy/staging-pair-rollout.py --production recover
    python3 -B infrastructure/deploy/staging-pair-rollout.py --production rollback

Recovery failures retain the journal. Keep two retained Web releases and sufficient headroom for the transient reader. A tab outside the retention window must reload before continuing. Check the exact production Web/API IDs, versioned asset retrieval, no-store on login and RSC, a rejected old action, and both scheduled and request-path consumers after deployment.
