-- 065 — Accept UI construction_status taxonomy on listing_verifications
--
-- Physical stages (002): bare_land | excavation | foundation | walling | roofing | finishing | completed
-- UI taxonomy (agency / WhatsApp): finished | semi_finished | under_construction | off_plan | plots
--
-- App code maps UI → physical on write. This CHECK widen is belt-and-suspenders so a
-- missed mapper never 500s agency submit. Also applied on boot via auto-migrate.

ALTER TABLE IF EXISTS listing_verifications
    DROP CONSTRAINT IF EXISTS listing_verifications_construction_status_check;

ALTER TABLE IF EXISTS listing_verifications
    ADD CONSTRAINT listing_verifications_construction_status_check
    CHECK (
        construction_status IS NULL OR construction_status IN (
            'bare_land', 'excavation', 'foundation', 'walling',
            'roofing', 'finishing', 'completed',
            'finished', 'semi_finished', 'under_construction',
            'off_plan', 'plots'
        )
    );
