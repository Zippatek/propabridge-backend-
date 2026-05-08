'use strict'

/**
 * Collapse arbitrary admin/UI tokens to **`sale` | `rent`** only.
 *
 * Production DBs may still run an older `properties_listing_type_check` than
 * migration 022; values like `commercial` or `shortlet` then cause 500s.
 * Use `property_type` / other columns for land vs commercial distinctions.
 *
 * @param {unknown} raw
 * @returns {'sale'|'rent'|null} null only when input is absent / blank (skip PATCH field)
 */
function normalizeListingType(raw) {
  if (raw === undefined || raw === null) return null
  const trimmed = String(raw).trim()
  if (!trimmed) return null

  let s = trimmed.toLowerCase()
  s = s.replace(/[\u2013\u2014\u2212]/g, '-').replace(/\s+/g, ' ').trim()

  const slug = s.replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '')

  const rentalLike =
    slug === 'rent' ||
    slug === 'shortlet' ||
    slug === 'for_rent' ||
    slug === 'rental' ||
    slug === 'lease' ||
    slug.includes('shortlet') ||
    slug.includes('short_let') ||
    /\b(for\s+rent|to\s+rent)\b/.test(s) ||
    /\b(short\s*let|shortlet)\b/.test(s)

  if (rentalLike || (/\brent\b/.test(s) && !/\bfor\s+sale\b/.test(s) && !/\bresale\b/.test(s))) {
    return 'rent'
  }

  return 'sale'
}

module.exports = {
  normalizeListingType,
}
