'use strict'

/**
 * Collapse arbitrary admin/UI/legacy tokens to one of the **8 canonical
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

  // DUPLEX is specifically duplex; everything else house-ish maps to house.
  if (slug === 'duplex') return 'duplex'

  if (
    slug === 'apartment' ||
    slug === 'flat' ||
    slug.includes('flat') ||
    slug.includes('apartment')
  ) {
    return 'apartment'
  }

  if (slug === 'bungalow') return 'bungalow'

  if (
    slug === 'land' ||
    slug === 'plot' ||
    slug.includes('land') ||
    slug.includes('plot')
  ) {
    return 'land'
  }

  if (
    slug === 'shop' ||
    slug === 'office' ||
    slug.includes('shop') ||
    slug.includes('office') ||
    slug.includes('commercial') ||
    slug.includes('mixed_use')
  ) {
    return 'commercial'
  }

  if (slug.includes('villa')) return 'villa'
  if (slug.includes('penthouse')) return 'penthouse'

  // detached / semi-detached / terrace / townhouse / residential / anything
  // else house-ish — and the final catch-all — collapse to house.
  return 'house'
}

const CANONICAL = new Set([
  'apartment', 'house', 'duplex', 'bungalow', 'land', 'commercial', 'villa', 'penthouse',
])

module.exports = {
  normalizePropertyType,
}
