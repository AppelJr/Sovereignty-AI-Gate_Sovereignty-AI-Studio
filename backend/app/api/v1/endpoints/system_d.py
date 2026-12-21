"""Owner-scoped, read-only System D / ULPA dashboard endpoint."""

from __future__ import annotations

from datetime import datetime, timezone
from typing import Any

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy import text
from sqlalchemy.orm import Session

from app.config import settings
from app.core.database import get_db
from app.dependencies import get_current_active_user
from app.models.user import User

router = APIRouter()

_REQUIRED_TABLES = (
    "ulpa_lane.lane_meter",
    "ulpa_lane.operation",
    "ulpa_lane.scar_event",
    "ulpa_lane.alert_outbox",
    "ulpa_lane.provider_transfer",
    "ulpa_lane.queue_release",
    "ulpa_lane.trusted_owner_key",
    "ulpa_lane.verified_owner_authorization",
)


def _rows(db: Session, statement: str, params: dict[str, Any] | None = None) -> list[dict[str, Any]]:
    return [dict(row) for row in db.execute(text(statement), params or {}).mappings().all()]


def _scalar(db: Session, statement: str, params: dict[str, Any] | None = None) -> Any:
    return db.execute(text(statement), params or {}).scalar_one()


@router.get("/overview")
def get_system_d_overview(
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_active_user),
) -> dict[str, Any]:
    """Return owner-only ULPA aggregates; never returns prompts or operation payloads."""

    owner_username = settings.sovereign_owner_username
    owner_identity = settings.sovereign_owner_identity
    if not owner_username or not owner_identity:
        raise HTTPException(
            status_code=503,
            detail={
                "status": "NOT_CONFIGURED",
                "reason": "SOVEREIGN_OWNER_USERNAME and SOVEREIGN_OWNER_IDENTITY must be configured",
            },
        )
    if current_user.username != owner_username:
        raise HTTPException(status_code=403, detail={"status": "BLOCKED_OWNER_SCOPE"})

    # This endpoint is intentionally read-only, including at the transaction level.
    db.execute(text("SET TRANSACTION READ ONLY"))

    missing: list[str] = []
    for relation in _REQUIRED_TABLES:
        present = _scalar(
            db,
            "SELECT to_regclass(:relation) IS NOT NULL",
            {"relation": relation},
        )
        if not present:
            missing.append(relation)
    if missing:
        raise HTTPException(
            status_code=503,
            detail={"status": "BLOCKED_SCHEMA_INCOMPLETE", "missing_tables": missing},
        )

    owner_params = {"owner_identity": owner_identity}
    meters = _rows(
        db,
        """
        SELECT lane_id, provider_id, unit, status,
               COUNT(*)::int AS meter_count,
               SUM(granted_units)::bigint AS granted_units,
               SUM(consumed_units)::bigint AS consumed_units,
               SUM(granted_units - consumed_units)::bigint AS remaining_units
          FROM ulpa_lane.lane_meter
         GROUP BY lane_id, provider_id, unit, status
         ORDER BY lane_id, provider_id, unit, status
        """,
    )
    operations = _rows(
        db,
        """
        SELECT lane_id, provider_id, unit, state,
               COUNT(*)::int AS operation_count,
               SUM(attempt_count)::bigint AS attempts_total,
               COUNT(*) FILTER (WHERE state = 'QUEUED')::int AS queued_count,
               COUNT(*) FILTER (WHERE state = 'RUNNING')::int AS running_count
          FROM ulpa_lane.operation
         GROUP BY lane_id, provider_id, unit, state
         ORDER BY lane_id, provider_id, unit, state
        """,
    )
    alerts = _rows(
        db,
        """
        SELECT severity, COUNT(*)::int AS total,
               COUNT(*) FILTER (WHERE delivered_at IS NULL)::int AS pending
          FROM ulpa_lane.alert_outbox
         GROUP BY severity
         ORDER BY severity
        """,
    )
    scar_events = _rows(
        db,
        """
        SELECT event_type, COUNT(*)::int AS total, MAX(created_at) AS latest_at
          FROM ulpa_lane.scar_event
         GROUP BY event_type
         ORDER BY event_type
        """,
    )
    transfers = _rows(
        db,
        """
        SELECT lane_id, source_provider, destination_provider, unit,
               COUNT(*)::int AS transfer_count, SUM(amount)::bigint AS amount_total
          FROM ulpa_lane.provider_transfer
         GROUP BY lane_id, source_provider, destination_provider, unit
         ORDER BY lane_id, source_provider, destination_provider, unit
        """,
    )
    queue_releases = _rows(
        db,
        """
        SELECT o.lane_id, o.provider_id, o.unit,
               COUNT(*)::int AS released_count
          FROM ulpa_lane.queue_release q
          JOIN ulpa_lane.operation o ON o.operation_id = q.operation_id
         GROUP BY o.lane_id, o.provider_id, o.unit
         ORDER BY o.lane_id, o.provider_id, o.unit
        """,
    )
    authorization_records = _rows(
        db,
        """
        SELECT action_type, COUNT(*)::int AS total,
               COUNT(*) FILTER (WHERE consumed_at IS NOT NULL)::int AS consumed,
               COUNT(*) FILTER (
                 WHERE consumed_at IS NULL AND expires_at <= clock_timestamp()
               )::int AS expired_unused
          FROM ulpa_lane.verified_owner_authorization
         GROUP BY action_type
         ORDER BY action_type
        """,
    )

    key_summary = _rows(
        db,
        """
        SELECT
          COUNT(*) FILTER (WHERE active AND algorithm = 'ML-DSA-87')::int AS active_mldsa87,
          COUNT(*) FILTER (WHERE active AND algorithm = 'Ed25519')::int AS active_ed25519,
          (
            SELECT COUNT(*)::int
              FROM (
                SELECT owner_identity
                  FROM ulpa_lane.trusted_owner_key
                 WHERE active AND owner_identity = :owner_identity
                 GROUP BY owner_identity
                HAVING BOOL_OR(algorithm = 'ML-DSA-87')
                   AND BOOL_OR(algorithm = 'Ed25519')
              ) paired
          ) AS active_owner_key_pairs
        FROM ulpa_lane.trusted_owner_key
        WHERE owner_identity = :owner_identity
        """,
        owner_params,
    )[0]

    verifier_role_exists = bool(
        _scalar(
            db,
            "SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ulpa_owner_verifier')",
        )
    )
    verifier_insert_ready = False
    if verifier_role_exists:
        verifier_insert_ready = bool(
            _scalar(
                db,
                """
                SELECT
                  has_table_privilege(
                    'ulpa_owner_verifier',
                    'ulpa_lane.verified_owner_authorization',
                    'INSERT'
                  )
                  AND has_table_privilege(
                    'ulpa_owner_verifier',
                    'ulpa_lane.trusted_owner_key',
                    'SELECT'
                  )
                """,
            )
        )

    owner_admin_role_exists = bool(
        _scalar(
            db,
            "SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ulpa_owner_admin')",
        )
    )
    owner_admin_role_ready = False
    if owner_admin_role_exists:
        owner_admin_role_ready = bool(
            _scalar(
                db,
                """
                SELECT
                  has_table_privilege('ulpa_owner_admin', 'ulpa_lane.trusted_owner_key', 'INSERT')
                  AND has_table_privilege('ulpa_owner_admin', 'ulpa_lane.trusted_owner_key', 'UPDATE')
                """,
            )
        )

    key_pair_ready = key_summary["active_owner_key_pairs"] > 0
    authorization_status = (
        "BLOCKED_OWNER_VERIFIER_NOT_PROVISIONED"
        if not verifier_insert_ready
        else "BLOCKED_OWNER_ADMIN_NOT_PROVISIONED"
        if not owner_admin_role_ready
        else "BLOCKED_OWNER_KEYS_NOT_PROVISIONED"
        if not key_pair_ready
        else "READY"
    )

    return {
        "status": "CONNECTED",
        "read_only": True,
        "source": "postgresql:ulpa_lane",
        "as_of": datetime.now(timezone.utc).isoformat(),
        "lanes": ["SPEECH", "TEXT", "IMAGE", "BUILD"],
        "meters": meters,
        "operations": operations,
        "alerts": alerts,
        "scar_events": scar_events,
        "transfers": transfers,
        "queue_releases": queue_releases,
        "owner_authorization": {
            "status": authorization_status,
            "keys": key_summary,
            "verifier_role_ready": verifier_insert_ready,
            "owner_admin_role_ready": owner_admin_role_ready,
            "records": authorization_records,
        },
    }
