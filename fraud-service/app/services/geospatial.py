"""
Geospatial verification service — §10 of the verification spec.

Given a plot polygon and a declared sqm, produces:
  - detected_built_footprint_sqm  (from U-Net on Sentinel-2 / commercial imagery)
  - footprint_delta_pct           = (detected - declared_built_up) / declared_built_up * 100
  - iou_with_declared_polygon
  - roof_present, roof_completed_class
  - geospatial_anomalies          (list of codes that should be raised as findings)
  - model_confidence

Honest contract: when the model or imagery isn't available, this returns
status='unavailable' with model_confidence=0. The admin queue is responsible
for surfacing that — we never invent footprints. Faking the moat would
poison the data going to reviewers and destroy the whole point of the gate.

Production existence checks do **not** use this U-Net path. They use
multi-source PostGIS footprints (Open Buildings + Microsoft GlobalML +
Overture + OSM) merged via `mergeFootprints` / `runOpenBuildingsCheck`
(~4M rows). Training a custom U-Net would be a multi-week ML project that
will not beat that stack for Nigeria plot existence at our cost/scale.
Keep this stub `unavailable` unless leadership explicitly funds model work.

Wire-up (only if ever funded):
  - GEE_SERVICE_ACCOUNT_KEY  (path or JSON content) for imagery ingest
  - UNET_MODEL_PATH          (local file or GCS URI) for inference
  - When neither is set, run() returns {'status': 'unavailable', ...}
"""

from __future__ import annotations

import logging
import os
from dataclasses import dataclass, asdict
from typing import Any

logger = logging.getLogger(__name__)


@dataclass
class GeospatialResult:
    status: str                            # 'ok' | 'unavailable' | 'error'
    imagery_source: str | None = None
    imagery_date: str | None = None        # ISO date
    imagery_cloud_cover_pct: float | None = None
    detected_built_footprint_sqm: float | None = None
    footprint_delta_pct: float | None = None
    iou_with_declared_polygon: float | None = None
    roof_present: bool | None = None
    roof_completed_class: str | None = None    # 'none' | 'partial' | 'complete'
    geospatial_anomalies: list[str] | None = None
    model_confidence: float = 0.0
    note: str | None = None

    def to_dict(self) -> dict[str, Any]:
        d = asdict(self)
        if d["geospatial_anomalies"] is None:
            d["geospatial_anomalies"] = []
        return d


def _model_available() -> bool:
    return bool(os.getenv("GEE_SERVICE_ACCOUNT_KEY")) and bool(os.getenv("UNET_MODEL_PATH"))


def run(plot_polygon_geojson: dict, declared_built_up_sqm: float | None,
        construction_status: str | None) -> GeospatialResult:
    """Run the geospatial cross-check on a single plot.

    Args:
        plot_polygon_geojson: GeoJSON Polygon (WGS84).
        declared_built_up_sqm: From the verification record's built_up_area_sqm.
        construction_status: From the verification record's construction_status,
            used to compare against detected roof completion.
    """
    if not _model_available():
        return GeospatialResult(
            status="unavailable",
            note=(
                "Geospatial model not deployed. Set GEE_SERVICE_ACCOUNT_KEY and "
                "UNET_MODEL_PATH to enable footprint cross-check."
            ),
        )

    # Real implementation lives below this line. Until the model is deployed
    # we return 'unavailable' rather than fabricated numbers — the verification
    # gate is meaningless if the moat lies.
    try:
        from .geospatial_unet import infer  # type: ignore
    except ImportError:
        logger.warning("U-Net inference module not present yet")
        return GeospatialResult(
            status="unavailable",
            note="U-Net inference module not present in this build.",
        )

    try:
        out = infer(plot_polygon_geojson)
    except Exception as exc:
        logger.exception("Geospatial inference failed: %s", exc)
        return GeospatialResult(status="error", note=str(exc))

    detected = float(out["detected_built_footprint_sqm"])
    iou = float(out["iou_with_declared_polygon"])
    roof_class = out.get("roof_completed_class")
    confidence = float(out.get("model_confidence", 0.0))

    delta_pct = None
    if declared_built_up_sqm and declared_built_up_sqm > 0:
        delta_pct = (detected - declared_built_up_sqm) / declared_built_up_sqm * 100.0

    anomalies: list[str] = []
    if delta_pct is not None and abs(delta_pct) > 25.0:
        anomalies.append("size_mismatch")
    if iou < 0.7:
        anomalies.append("structure_outside_polygon")
    if construction_status == "completed" and roof_class != "complete":
        anomalies.append("roof_absent_but_declared_complete")
    if confidence < 0.6:
        anomalies.append("low_model_confidence")

    return GeospatialResult(
        status="ok",
        imagery_source=out.get("imagery_source"),
        imagery_date=out.get("imagery_date"),
        imagery_cloud_cover_pct=out.get("imagery_cloud_cover_pct"),
        detected_built_footprint_sqm=detected,
        footprint_delta_pct=delta_pct,
        iou_with_declared_polygon=iou,
        roof_present=out.get("roof_present"),
        roof_completed_class=roof_class,
        geospatial_anomalies=anomalies,
        model_confidence=confidence,
    )
