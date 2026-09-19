# Geo verification datasets — download & load

Scripts under `api-gateway/scripts/geo/` fetch and (optionally) load the priority
footprint layers from [`docs/VERIFICATION_DATA_SOURCES.md`](../../../../propabridge-dashboard/docs/VERIFICATION_DATA_SOURCES.md)
in the dashboard repo.

## FCT / Kaduna / Niger — Overture + GRID3 (one command)

Laptop Cloud SQL (public IP) is often firewalled. **ECS `propabridge-prod` already
has `DATABASE_URL` / `DB_*` and can reach Cloud SQL.** Do not use Hexa AWS.

```bash
# On the api-gateway task / a one-shot ECS task in the same VPC:
cd /app
bash api-gateway/scripts/geo/ingest_fct_kaduna_niger.sh
```

That downloads official Overture buildings + `division_area` for the three
state bboxes, clips GRID3 Settlement Extents v4.1 to the same envelope
(~463k settlement blocks, not the 3-polygon fixture), and loads PostGIS.

From a laptop with Cloud SQL Auth Proxy:

```bash
cloud-sql-proxy --address 127.0.0.1 --port 5434 \
  studio-6084005125-75144:us-central1:propabridge-database
INGEST_DB_HOST=127.0.0.1 INGEST_DB_PORT=5434 \
  bash api-gateway/scripts/geo/ingest_fct_kaduna_niger.sh
```

Row counts after load: `overture_buildings`, `district_boundaries`
(`source = grid3_settlement_extents` and `overture_divisions`).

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

python3 api-gateway/scripts/geo/sentinel_built_delta.py \
  --lat 9.0324992 --lng 7.3894772 --listing-id PB-ABJ-44317

# Ops wrapper (same EE path; writes local chips dir):
bash api-gateway/scripts/geo/fetch_sentinel_chips.sh \
  --lat 9.0324992 --lng 7.3894772 --listing-id PB-ABJ-44317
```

### Production wiring (Cloud Run)

| Item | Value |
|---|---|
| Secret Manager | `EARTHENGINE_SA_KEY` (SA JSON) |
| Mount | `/secrets/earthengine/key.json` |
| Env | `GOOGLE_APPLICATION_CREDENTIALS=/secrets/earthengine/key.json` |
| Env | `EARTHENGINE_PROJECT=studio-6084005125-75144` |
| Env | `EARTH_ENGINE_ENABLED` (optional; default ON). Admin Settings toggle persists in `platform_settings` |
| Hook | `POST /admin/verifications/:id/geo-checks` + Recheck |
| Cache | `listing_verifications.sentinel_temporal_result` / `_at` (30 days) |
| Chips | `gs://propabridge-listings-us/geo/sentinel/{listing_id}/t0.jpg` + `t1.jpg` (public URLs in JSON `chip_urls`) |
| Findings | `geo.temporal_structure` / `geo.temporal_no_structure` |

Cost control: Admin → Settings → **Earth Engine / satellite analysis** pauses new EE
calls (returns cached result). Does **not** cancel the GCP Basic Subscription.

Runs for land / off-plan / vacant-looking satellite stage. Durable store is the
`built_delta` scalar + plain-English message **and** GCS before/after RGB chips
(ops can see thumbs in Queue; audit trail for certificates / Evidence UX).
Recheck / `force=true` regenerates chips (overwrites object + cache-busts URL).

### Why no custom U-Net

Fraud-service U-Net path stays `unavailable` on purpose. Production existence
uses multi-source PostGIS footprints (Open Buildings + MS + Overture + OSM,
~4M rows) via `mergeFootprints` / `runOpenBuildingsCheck`. A custom Sentinel
U-Net would be a large ML project and will not beat that stack for Nigeria
plot existence at our scale/cost — see `VERIFICATION_DATA_SOURCES.md` § “Do
not bother with”.

## Licenses

| Source | Tag | License |
|---|---|---|
| Google Open Buildings | `v3_*` | CC BY 4.0 |
| Microsoft GlobalML | `ms_global_ml_*` | CDLA Permissive 2.0 |
| OSM / Geofabrik | `osm_geofabrik_*` | ODbL |
| Overture | `overture_*` | per-feature (+ Overture attribution) |
| Sentinel-2 | chips / built_delta | Copernicus open |
