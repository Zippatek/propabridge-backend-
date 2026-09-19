# Pin precision, landmark anchoring and open geodata

Operational notes for the landmark-relative resolution work. Read this before
changing anything that decides where a property "is".

## The problem this solves

A buyer pastes "Durumi, Along American International School, Abuja". We used
to geocode that, get a district centroid, and then describe satellite
structures, building footprints, street-level imagery and amenity distances as
though that centroid were the property. It frequently was not. Nigerian
addressing is landmark-relative and there is no usable parcel or title API, so
the honest answer is often "we placed this to a block, not a building".

**We do not claim AGIS, a title-registry API, or title insurance. We do not
check land registries.** That is stated in the standing footer on every report
at every tier.

## Precision tiers

`src/services/landmark/pinPrecisionTier.js` derives a tier and gates what the
report may say. `mayClaim(tier, claimKey)` is the single gate;
`verification-orders.js` calls it before emitting any location-dependent
sentence.

| Tier | Accuracy | May say | Must not say |
|---|---|---|---|
| `rooftop` | ~15 m | building, footprint area, roof, frontage, amenity distances | — |
| `street` | ~40 m | frontage, gate, street | which unit in a compound or terrace |
| `block` | ~150 m | block name, anchoring landmark, candidate count; distances **from the landmark** | any specific structure, roof or footprint |
| `district` | area only | district exists and what it is like, price plausibility, all non-location checks | satellite structure description, footprint area, roof count, "facing the property", amenity distances from the pin |
| `unresolved` | — | that we could not place it; ask for a shared location or gate photo | anything location-specific |

Rooftop requires **rooftop-grade provenance** — `capture_gps`, `field_gps`,
`ops_verified` or `manual`. Text alone never promotes to rooftop, no matter how
decisive the candidate ranking looks.

## Street-level imagery

- Street View **metadata is free and unlimited**, so it is always queried
  before any Static image spend. `findPano()` does this.
- Nearest pano > 40 m is never captioned "Facing the property" — it becomes
  "nearest street imagery in the area, {N}m from our pin".
- Nearest pano > 150 m is **not shown as evidence at all**, and we do not buy
  the frames.
- When Google returns no coverage, `mapillary.js` tries community imagery.
  Silently skipped when `MAPILLARY_TOKEN` is unset. Mapillary is CC BY-SA and
  the attribution ships with every frame. Community imagery is never captioned
  "facing the property".

## Google Maps Platform terms

Service Specific Terms §6.3.1 allows caching Google coordinates for at most 30
consecutive days. `place_id` and `pano_id` are explicitly exempt and may be
stored permanently.

`googlePinCache.js` implements this:

1. Prefer deriving the stored pin from **open data** (Overture / OSM / Open
   Buildings) so there is no Google coordinate to expire.
2. Where a Google coordinate is held, record `pin_google_fetched_at` and expire
   it after 30 days — refreshing from the stored `place_id` where possible.
3. On expiry, clear the coordinate but keep `google_place_id` / `google_pano_id`.

**Our own pins are ours.** `capture_gps`, `field_gps`, `ops_verified` and
`manual` are unaffected by any of this.

Run the sweep on a schedule:

```
node -e "require('./src/services/googlePinCache').sweepExpiredGooglePins(require('./src/config/database').pool).then(console.log)"
```

## Cooperative pins

`POST /internal/seller-pin` accepts what a seller sends back on WhatsApp.

| Input | Provenance | Rooftop-eligible? |
|---|---|---|
| Gate photo with EXIF GPS | `capture_gps` | yes — the camera wrote the coordinate |
| WhatsApp shared location | `shared_location` | **no** — the marker can be dragged before sending |

A `shared_location` pin lifts the tier to street and no further. It also cannot
overwrite a pin ops already corrected, because `stampPropertyPin` refuses
weaker sources. If the EXIF shows editing software, the coordinate is
downgraded to `shared_location` — it is no longer a camera reading.

**A seller who does not send a pin is not penalised.** A missing pin lowers
what we are willing to claim; it is never reported as a mark against them.

## Open geodata — what is and is not loaded

`scripts/ingest-open-geodata.js` loads Overture buildings, Overture divisions
and GRID3 Nigeria Settlement Extents v4.1 into PostGIS.

> **Status: the full FCT / Kaduna / Niger datasets are NOT loaded in
> production yet.** Overture for Nigeria is multi-gigabyte GeoParquet and
> extracting it is a DuckDB job, not something to stream through Node inside a
> request path. The migration, the schema, the loader and a small committed
> fixture are all in place, so candidate ranking is exercised end to end — but
> until the extraction is run against prod, `buildingCandidates` reports
> `status: 'not_run'` with `note: 'no database'` or an empty candidate set, and
> the resolver correctly stays at block tier.

Fixture load (what CI and local development use):

```
node api-gateway/scripts/ingest-open-geodata.js --fixtures
```

Real extraction and load — the DuckDB and `ogr2ogr` commands are in the header
comment of `scripts/ingest-open-geodata.js`. Summary:

```
# Overture buildings, bbox-subset to FCT
duckdb -c "INSTALL spatial; LOAD spatial; INSTALL httpfs; LOAD httpfs; COPY (...) TO 'fct-buildings.jsonl' (FORMAT JSON);"
node api-gateway/scripts/ingest-open-geodata.js --buildings fct-buildings.jsonl --release 2026-08-20.0

# GRID3 settlement extents
ogr2ogr -f GeoJSONSeq grid3-fct.jsonl NGA_SettlementExtents_v4_1.gpkg -where "state_name IN ('Federal Capital Territory','Kaduna','Niger')"
node api-gateway/scripts/ingest-open-geodata.js --districts grid3-fct.jsonl --district-source grid3_settlement_extents
```

### Open Buildings confidence

The per-building confidence Google publishes is an **uncalibrated ranking, not
a probability**. A blanket 0.65 cutoff therefore means different things in
different places. Google publishes a per-S2-cell confidence at which precision
reaches 90%, and `buildingCandidates.js` uses that. A cell with no published
threshold is **not** treated as "reject everything".

### Missing footprints are never evidence against a seller

Google Open Buildings inference is from May 2023, so newer Abuja estates are
simply absent. Microsoft's Nigeria recall is around 69%. **Absence of a
footprint is not evidence of absence of a building**, and the code must never
report it as one.

### Licensing

- Overture / Microsoft / OSM / GRID3 are **ODbL**. The PostGIS store is
  **internal**. Publishing a report that cites a footprint area is Produced
  Work and is fine; republishing the conflated database would trigger
  share-alike.
- Google Open Buildings is **CC BY 4.0** and needs attribution wherever shown.
- Mapillary is **CC BY-SA**.

`buildingCandidates.attributions()` returns the lines; the dashboard renders
them under the location block.

## Calibration

We assert that block tier means "about 150 m". `scripts/pin-calibration.js`
is how we find out whether that is true.

```
node api-gateway/scripts/pin-calibration.js --file data/calibration/durumi.json
node api-gateway/scripts/pin-calibration.js --file ... --persist   # writes pin_calibration_labels
```

Ground truth is **only ever a human on-site observation**. A geocode is not
ground truth and neither is another model's output. The shipped Durumi
fixtures are openly marked `pending_ground_truth` and are skipped by the
scorer: four honest stubs rather than two hundred invented labels, because a
fabricated ground truth would read as evidence while being worthless.

**No tier accuracy is claimed yet.** The harness runs end to end; the numbers
are genuinely unknown until ops collects real coordinates.

## NIPOST AVS

`nipostAvs.js` is a **documented stub that calls nothing**. There is no partner
agreement and no credentials, so there is no address-verification claim to
make. Buyer-facing copy is `null` in every unconfigured state.

Partner onboarding entry points — **not** API endpoints:
<https://verify.nipost.gov.ng>, <https://avs.nipost.gov.ng>

When an agreement lands: set `NIPOST_AVS_ENABLED=true`, `NIPOST_AVS_BASE_URL`
and `NIPOST_AVS_API_KEY`, then implement the request contract in `lookup()`.
Nothing else needs to change.

## Per-order API budget

`perOrderGeoPath.js` fixes and counts the Google sequence, because L1 is
₦50,000 / US$40 and that has to cover every call.

| Step | API | Calls | Billable |
|---|---|---|---|
| 1 | Geocoding | 1 | yes |
| 2 | Places Text Search (New) | 2 | yes |
| 3 | Places Nearby Search (New) | 1 | yes |
| 4 | Street View metadata | 4 | **no — free and unlimited** |
| 5 | Street View Static | 3 | yes |

`createGeoBudget().spend(bucket)` returns `false` once a bucket is exhausted,
so a rambling advert with nine landmarks cannot quietly cost nine text
searches. Note that Text Search (New) `locationRestriction` accepts only a
**rectangle**, not a circle — Nearby Search accepts a circle.

No new paid vendors. No SkySat, no Maxar, no what3words.

## Advert photo provenance

`advertPhotoProvenance.js` is **deliberately independent of pin accuracy** — a
stolen photo set is worth knowing about whether or not we placed the property,
and at unresolved tier it is often the only hard evidence in the report.

Two signals: a perceptual hash (dHash) against our own records via
`mediaProvenance`, and a reverse image search of the lead photo via the
existing Serper lens endpoint. A match is a reason to ask a question, never
proof of fraud — the same photos legitimately appear when one property is
listed by several agents. Our own stock matching our own records is a
duplicate-listing note; a pasted third-party advert never inherits that
reassurance. Hashes stay internal and never reach customer copy.

## Tests

```
node api-gateway/src/services/landmark.test.js          # 57 groups
node api-gateway/src/services/geoIntegrations.test.js   # 35 groups
node --test api-gateway/src/services/verification-orders.test.js \
            api-gateway/src/services/listingFetch.test.js \
            api-gateway/src/services/l1ReportBlocks.test.js \
            api-gateway/src/services/paystack.test.js
```
