'use strict';

const { resolveNeighborhoodCoverUrl } = require('./media/neighborhoodCover');
const { listingCoverForNeighborhood } = require('./media/neighborhoodListingCover');

async function rowToNeighborhood(r) {
    const slug = r.slug || (r.name ? r.name.toLowerCase().replace(/[^a-z0-9]+/g, '-') : null);
    let coverImage = resolveNeighborhoodCoverUrl(slug, r.name, r.city, r.cover_image);
    const fromListing = await listingCoverForNeighborhood(r.name);
    if (fromListing) coverImage = fromListing;

    return {
        id: r.id,
        slug,
        name: r.name,
        city: r.city,
        center: r.center,
        safetyScore: r.safety_score != null ? Number(r.safety_score) : null,
        amenities: r.amenities,
        averagePrice: r.average_price != null ? Number(r.average_price) : null,
        listingCount: r.listing_count,
        population: r.population,
        demographics: r.demographics,
        reviews: r.reviews,
        coverImage,
        description: r.description,
        status: r.status || 'verified',
        source: r.source || 'admin',
        submittedByAgencyId: r.submitted_by_agency_id || null,
        submittedAt: r.submitted_at || null,
        verifiedAt: r.verified_at || null,
        verifiedBy: r.verified_by || null,
        rejectionReason: r.rejection_reason || null,
        normalizedName: r.normalized_name || null,
    };
}

module.exports = { rowToNeighborhood };
