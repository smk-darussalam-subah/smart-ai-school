# Staging Web/API pair rollout

The staging workflow uses the pair controller. The existing shared ingress keeps
its staging upstream names and does not load the staging pair gate configuration.
The production workflow keeps its application and ingress steps.

## Commissioning contract

Commissioning the staging gate is a separate runtime change. The workflow stops
at preflight until the contract is in place.

- The staging-only `smk-staging-pair-gate` container uses
  `staging-pair-gate.conf`. It is on `smk-staging-net` with
  `smk-staging-web` and `smk-staging-api` as aliases. It carries
  `org.diis.staging.gate=1`. The old application containers cannot retain those
  names while the gate is in use.
- The deploy account owns `~/.local/state/diis-staging-pair` with mode 0700.
  The gate mounts its `gate` child read-only at
  `/var/lib/diis-staging-pair`. The `gate` and `gate/releases` directories
  are readable by the Nginx worker. Neither directory contains credentials.
- Build and provision the initial staging pair using
  `docker-compose.staging-pair.yml` with a single slot and a single release
  key. The Web build and runtime use that release's API alias. The build must
  emit the matching deployment ID. The app services publish no raw host port.
  Provision the migrate image tag too. Register the running base with
  `staging-pair-rollout.py register REVISION RELEASE SLOT` under the existing
  deploy host lock. Registration checks the image labels, actual container
  images, topology, both services, and the rendered deployment ID.
- Verify that the shared ingress routes to the staging gate and that there are
  no alternate exposed ports for the app pair before permitting runtime QA.

## Cutover and recovery

The build is prepared while the previous pair serves traffic. Before stopping
that pair, the controller writes the rollback receipt and removes admission.
Requests during the transition receive HTTP 503. The old Web stops before its
API so requests already admitted can finish against their original API.
The new API starts and passes its DB readiness check before the new Web starts.
Admission opens when both running container images and the Web deployment ID
agree with the receipt. The independent shared ingress postcheck remains
read-only and triggers application rollback on failure.

The gate requires the active release ID for Next Server Actions and
direct RPP writes. A stale ID receives HTTP 409 before upstream. API identity
uses a per-release alias so that an admitted action cannot be rerouted to a
different API release. The Next.js deployment ID is a version selector, and
application authentication and assignment checks still apply.

A failed transition stops the candidate, starts the pinned previous containers
and restores admission only after verifying them. Keep the recorded images and
containers until the next accepted release. If the automatic recovery is
interrupted, a later authorized operator can run `recover` under the same deploy
host lock. A post-release `rollback` validates the recorded target containers
before pausing admission. If the target fails to start or becomes unhealthy
during the switch, the controller restores the pair that was serving at the
start of rollback and reports the rollback failure. Admission reopens only
after both services of the restored pair pass readiness checks. If restoration
fails or is interrupted, admission stays closed until `recover` can verify
that same pair. It follows the recovery direction recorded in the journal.

This workflow supports releases whose Prisma migration tree matches the admitted
base. It runs `prisma migrate status` and requires an up-to-date database. A
different migration tree needs its own compatible migration and recovery plan.
The controller does not apply migrations as part of an application-only
rollback contract.

Old tabs can retain entered Modul Ajar data while their version is unavailable.
This design does not keep both API workers running or provide old-build RSC or
static asset retention in staging. Those remain separate acceptance checks.
