# Geo verification datasets — download & load

Scripts under `api-gateway/scripts/geo/` fetch and (optionally) load the priority
footprint layers from [`docs/VERIFICATION_DATA_SOURCES.md`](../../../../propabridge-dashboard/docs/VERIFICATION_DATA_SOURCES.md)
in the dashboard repo.

## Local data layout

```
data/geo/
  ms/tiles/*.csv.gz          # Microsoft GlobalML AOI tiles
  osm/nigeria-latest.osm.pbf # Geofabrik Nigeria extract
  overture/*.geojsonl        # Overture buildings (city bboxes)
  sentinel/<id>/             # derived Sentinel chips / built_delta.json
  attribution/               # license notes
```

GCS mirror (after `--upload-gcs`): `gs://propabridge-listings-us/geo/`

## One-shot download

```bash
bash api-gateway/scripts/geo/download_priority_sources.sh
bash api-gateway/scripts/geo/download_priority_sources.sh --upload-gcs
```

## Load into Cloud SQL (PostGIS)

```bash
# Terminal A — Auth Proxy (port 5434; 5433 may be used by other projects)
cloud-sql-proxy --address 127.0.0.1 --port 5434 \
  studio-6084005125-75144:us-central1:propabridge-database

# Terminal B — Microsoft footprints
python3 api-gateway/scripts/geo/convert_ms_footprints.py \
  --tiles-dir data/geo/ms/tiles \
  --load --db-host 127.0.0.1 --db-port 5434 \
  --source-version ms_global_ml_202602

# Overture
bash api-gateway/scripts/geo/download_overture_buildings.sh
python3 api-gateway/scripts/geo/load_overture_footprints.py \
  --geojsonl data/geo/overture/buildings_aoi.geojsonl \
  --db-host 127.0.0.1 --db-port 5434 \
  --source-version overture_2026_07

# OSM buildings (needs: brew install osmium-tool)
bash api-gateway/scripts/geo/extract_osm_buildings.sh --load
```

Rows land in existing `building_footprints_abuja` distinguished by `source_version`.
`runOpenBuildingsCheck` already queries all rows with `confidence >= 0.7`.

## Sentinel-2 (land / off-plan)

Uses Google Earth Engine (`COPERNICUS/S2_SR_HARMONIZED`) via a **service
account** — not `earthengine authenticate` (Google blocks that desktop OAuth
client with “This app is blocked”).

### One-time setup (already done on founder Mac)

1. GCP project `studio-6084005125-75144` registered for commercial EE (**Limited**).
2. Service account: `earthengine-vos@studio-6084005125-75144.iam.gserviceaccount.com`
   with `roles/earthengine.writer` + `roles/serviceusage.serviceUsageConsumer`.
3. Key JSON **outside the repo** (never commit):
   `~/.config/earthengine/propabridge-ee.json`
4. Local env helper (also outside repo):
   `~/.config/earthengine/env.sh`

```bash
source ~/.config/earthengine/env.sh
# sets GOOGLE_APPLICATION_CREDENTIALS + EARTHENGINE_PROJECT + geo .venv on PATH

bash api-gateway/scripts/geo/fetch_sentinel_chips.sh \
  --lat 9.0324992 --lng 7.3894772 --listing-id PB-ABJ-44317
```

Writes `data/geo/sentinel/<listing_id>/built_delta.json` plus `t0`/`t1` thumb
URL text files. Script does **not** upload to GCS by default (stores derived
`built_delta` scalar locally).

### Not wired into live Verification Queue yet

`fetch_sentinel_chips.sh` is an ops script only. Live Queue temporal findings
still come from Gemini satellite vision via `geoDeepen.temporalFromSatelliteAnalysis`
(key mismatch noted in VERIFICATION_DATA_MOAT). Fraud-service U-Net path stays
`unavailable` until `GEE_SERVICE_ACCOUNT_KEY` + `UNET_MODEL_PATH` are set.

## Licenses

| Source | Tag | License |
|---|---|---|
| Google Open Buildings | `v3_*` | CC BY 4.0 |
| Microsoft GlobalML | `ms_global_ml_*` | CDLA Permissive 2.0 |
| OSM / Geofabrik | `osm_geofabrik_*` | ODbL |
| Overture | `overture_*` | per-feature (+ Overture attribution) |
| Sentinel-2 | chips / built_delta | Copernicus open |
