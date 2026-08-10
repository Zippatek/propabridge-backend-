'use strict'

/**
 * Collapse arbitrary admin/UI/WhatsApp/legacy tokens to one of the **8 canonical
 * property-type slugs**:
 *
 *   apartment | house | duplex | bungalow | land | commercial | villa | penthouse
 *
 * This mirrors the grouping in migration `025_normalize_property_types.sql`
 * (and the canonical taxonomy locked by `026_lock_taxonomy.sql`) so that any
 * value bound into `properties.property_type` satisfies the `property_type_check`
 * CHECK constraint. Long-lived staging databases carry legacy values such as
 * `detached`, `terrace`, `flat`, `plot`, or title-cased `House` that the admin
 * edit form re-submits verbatim — normalizing here keeps those writes valid.
 *
 * Unknown / empty / null input falls back to `'house'`, matching the
 * STEP 9 catch-all in migration 025.
 *
 * @param {unknown} raw
 * @returns {'apartment'|'house'|'duplex'|'bungalow'|'land'|'commercial'|'villa'|'penthouse'}
 */
function normalizePropertyType(raw) {
  if (raw === undefined || raw === null) return 'house'

  let s = String(raw).trim().toLowerCase()
  if (!s) return 'house'

  // Collapse unicode dashes + whitespace so 'semi—detached' / 'mixed use' match.
  s = s.replace(/[\u2013\u2014\u2212]/g, '-').replace(/\s+/g, ' ').trim()
  const slug = s.replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '')

  // Already canonical — short-circuit.
  if (CANONICAL.has(slug)) return slug

  // Explicit aliases (Propa WhatsApp answers + common admin paste values).
  if (EXPLICIT.has(slug)) return EXPLICIT.get(slug)

  // DUPLEX is specifically duplex; everything else house-ish maps to house.
  if (slug === 'duplex' || slug.includes('duplex')) return 'duplex'

  if (
    slug === 'apartment' ||
    slug === 'flat' ||
    slug === 'flats' ||
    slug === 'maisonette' ||
    slug.includes('apartment') ||
    // Word-boundary-ish: avoid matching accidental substrings inside other tokens.
    /(^|_)flat(s)?($|_)/.test(slug)
  ) {
    return 'apartment'
  }

  if (slug === 'bungalow' || slug.includes('bungalow')) return 'bungalow'

  if (
    slug === 'land' ||
    slug === 'plot' ||
    slug === 'plots' ||
    /(^|_)land($|_)/.test(slug) ||
    /(^|_)plot(s)?($|_)/.test(slug)
  ) {
    return 'land'
  }

  if (
    slug === 'shop' ||
    slug === 'shops' ||
    slug === 'office' ||
    slug.includes('shop') ||
    slug.includes('office') ||
    slug.includes('commercial') ||
    slug.includes('mixed_use') ||
    slug.includes('warehouse') ||
    slug.includes('retail')
  ) {
    return 'commercial'
  }

  if (slug.includes('villa')) return 'villa'
  if (slug.includes('penthouse')) return 'penthouse'

  // detached / semi-detached / terrace / townhouse / residential / mansion /
  // anything else house-ish — and the final catch-all — collapse to house.
  return 'house'
}

const CANONICAL = new Set([
  'apartment', 'house', 'duplex', 'bungalow', 'land', 'commercial', 'villa', 'penthouse',
])

/** Exact slug → canonical (after dash/space collapse). */
const EXPLICIT = new Map([
  ['terrace', 'house'],
  ['terraced', 'house'],
  ['terrace_house', 'house'],
  ['terraced_house', 'house'],
  ['townhouse', 'house'],
  ['town_house', 'house'],
  ['detached', 'house'],
  ['detached_house', 'house'],
  ['semi_detached', 'house'],
  ['semi_detached_house', 'house'],
  ['semidetached', 'house'],
  ['mansion', 'house'],
  ['residential', 'house'],
  ['home', 'house'],
  ['homes', 'house'],
  ['self_contain', 'apartment'],
  ['self_contained', 'apartment'],
  ['bedsitter', 'apartment'],
  ['studio', 'apartment'],
  ['shortlet', 'apartment'],
  ['serviced_apartment', 'apartment'],
  ['serviced_flat', 'apartment'],
  ['maisonette', 'apartment'],
  ['plot', 'land'],
  ['plots', 'land'],
  ['acreage', 'land'],
  ['shop', 'commercial'],
  ['shops', 'commercial'],
  ['office', 'commercial'],
  ['office_space', 'commercial'],
  ['warehouse', 'commercial'],
  ['retail', 'commercial'],
  ['mixed_use', 'commercial'],
])

module.exports = {
  normalizePropertyType,
  CANONICAL_PROPERTY_TYPES: [...CANONICAL],
}
