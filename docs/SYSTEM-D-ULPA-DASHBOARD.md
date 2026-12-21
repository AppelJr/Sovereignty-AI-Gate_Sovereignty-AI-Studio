# System D / ULPA dashboard integration

## Runtime path

`SGHv119.html` is the active Koder dashboard entry point. The System D panel uses the existing loopback Node bridge:

`SGHv119.html` → `127.0.0.1:9899/api/v1/*` → FastAPI on the internal backend network → the ULPA PostgreSQL schema.

The panel is read-only. It does not create allocations, release queue items, transfer provider capacity, mutate SCAR, or authorize operations.

## Explicit local connectivity

- The page defaults to the existing LOCAL/OFFLINE mode.
- The operator must explicitly enable the loopback bridge for the current page session.
- That action sets a session-only `hybrid` override; it does not persist a new network mode.
- Docker Compose permits only the internal `backend` and `gateway` service names for the Node bridge. `SG_ENABLE_REMOTE_NETWORK=0`; no public destination is added to the allowlist.
- The browser holds the JWT in JavaScript memory only. Sign-out clears it; it is never written to localStorage or sessionStorage.

## Owner scope

Set both environment variables on the backend:

- `SOVEREIGN_OWNER_USERNAME`: exact authenticated application username allowed to view the dashboard.
- `SOVEREIGN_OWNER_IDENTITY`: exact owner identity string provisioned in `ulpa_lane.trusted_owner_key`.

These values are separate because application authentication identity and cryptographic owner identity are distinct.

## Database prerequisite

Apply ULPA migrations 001, 002, 003, and 004 to the PostgreSQL database configured for the Studio backend. This PR does not apply migrations or seed owner identities, keys, provider allocations, or verifier roles.

The endpoint requires these relations:

- `ulpa_lane.lane_meter`
- `ulpa_lane.operation`
- `ulpa_lane.scar_event`
- `ulpa_lane.alert_outbox`
- `ulpa_lane.provider_transfer`
- `ulpa_lane.queue_release`
- `ulpa_lane.trusted_owner_key`
- `ulpa_lane.verified_owner_authorization`

A missing relation returns `BLOCKED_SCHEMA_INCOMPLETE`. Missing owner configuration, key pairs, or verifier/admin privileges are surfaced as blocked states. The endpoint executes `SET TRANSACTION READ ONLY` and returns aggregate counts only; it never returns prompts, completions, account identifiers, raw signatures, or authorization payloads.

## API

`GET /api/v1/system-d/overview`

- Requires an active Bearer-authenticated user.
- Requires exact match to `SOVEREIGN_OWNER_USERNAME`.
- Requires the configured `SOVEREIGN_OWNER_IDENTITY` to match the trusted key registry.
- Returns meter, operation/retry, alert outbox, SCAR event, provider transfer, queue release, and owner authorization aggregates.
- HTTP 503 means configuration/schema is incomplete; HTTP 403 means the authenticated identity is outside the owner scope.

## Evidence boundary

This is a read-only dashboard adapter, not an independent verifier. It reports the database's provisioned roles and trusted key records. It does not claim that owner signatures have been independently verified unless the separate ULPA owner-verifier service has performed that verification and registered the exact authorization.
