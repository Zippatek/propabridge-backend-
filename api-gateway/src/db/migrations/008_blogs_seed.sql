-- ─────────────────────────────────────────────────────────────────────────────
-- Migration 008 — Seed initial blog posts
-- ─────────────────────────────────────────────────────────────────────────────
-- Seeds the two production blog posts the consumer site already had hard-coded
-- in /data/blogs.ts so they keep rendering after the migration to Cloud SQL.
-- Idempotent on slug.
-- ─────────────────────────────────────────────────────────────────────────────

INSERT INTO blogs (slug, title, category, excerpt, content_html, cover_image, author_name, author_image, published, published_at)
VALUES
  ('living-in-gwarinpa',
   'What It''s Actually Like to Live in Gwarinpa — A Real Resident''s Guide',
   'GUIDE',
   'Gwarinpa is Abuja''s largest residential estate — but what is daily life actually like? This guide cuts through the listings and gives you the real picture.',
   '<p><em>"Gwarinpa isn''t glamorous. It''s something better — it''s genuinely liveable."</em></p><p>Every property listing for Gwarinpa says the same things: "spacious," "family-friendly," "great value," "close to amenities." None of that is wrong. But none of it tells you what it''s actually like to wake up there on a Tuesday morning.</p><h3>The mornings</h3><p>Gwarinpa runs early. By 6:30am the main roads are moving. If you work in the CBD, Maitama, or Wuse, expect 20–40 minutes depending on traffic.</p><h3>The sections</h3><p>Gwarinpa is not uniform. 1st and 2nd Avenue are oldest and cheaper; 6th and 7th Avenue are quieter; Gwarinpa 2 (Extension) is newer.</p><h3>Schools and families</h3><p>Gwarinpa has more private schools per square kilometre than almost anywhere else in Abuja outside Wuse 2.</p><h3>Power and water</h3><p>Power supply is inconsistent — most compounds run generators. Water supply is generally reliable, but confirm borehole access during viewing.</p><p><em>Search verified Gwarinpa listings on Propabridge — zero inspection fees, title documents visible before you call.</em></p>',
   'https://storage.googleapis.com/propabridge-listings-us/blogs/living-in-gwarinpa.jpg',
   'PROPABRIDGE TEAM',
   NULL,
   TRUE,
   '2026-03-06'::timestamp),

  ('renting-abuja',
   'First Time Renting in Abuja? Start Here. The Complete Honest Guide.',
   'GUIDE',
   'Renting in Abuja for the first time is genuinely exciting — and one of the easiest ways to lose money if you''re not prepared. This guide is the one we wish existed when most of us were first searching.',
   '<p><em>"Your first Abuja flat should be the start of something good — not the beginning of an expensive lesson."</em></p><h3>Step 1: Know your actual budget</h3><p>Abuja landlords typically charge one to two years'' rent upfront. If a flat rents for ₦1.5M per year and the landlord wants two years upfront, you need ₦3M available before you sign anything. Plus agency fees (typically 10%), legal fees (5–10%), and caution deposit.</p><h3>Step 2: Verify before you pay</h3><p>Demand to see the title document. Confirm the landlord''s identity matches the title. Visit at multiple times of day. Ask about generator, borehole, and security.</p><h3>Step 3: Get the agreement right</h3><p>Read every clause. Confirm renewal terms, exit notice, and who handles repairs.</p><p><em>Every Propabridge listing is verified before it goes live — title documents are visible before you even call.</em></p>',
   'https://storage.googleapis.com/propabridge-listings-us/blogs/renting-abuja.jpg',
   'AMINU S. MUHAMMAD',
   NULL,
   TRUE,
   '2026-03-05'::timestamp)
,
  ('first-time-homebuyer-s-guide-everything-you-need-to-know-before-getting-the-keys',
   'First-Time Homebuyer''s Guide — Everything You Need to Know Before Getting the Keys',
   'GUIDE',
   'Buying your first home in Nigeria is exciting and overwhelming in equal measure. Here''s the honest, end-to-end guide we wish every first-timer had read.',
   '<p>Buying a home is the largest financial decision most people will ever make — and in Nigeria, the process is full of moving parts that nobody walks you through unless you ask the right people the right questions. This guide is the one we wish every first-time buyer had.</p><h3>Step 1: Know your real budget</h3><p>The price on the listing is rarely the only number. Add agency fees (typically 5–10%), legal fees (5–10%), title perfection costs, governor''s consent, survey, and any outstanding ground rent. Budget 15–20% above the listed price for transaction costs alone.</p><h3>Step 2: Verify the title</h3><p>Demand to see the Certificate of Occupancy (C of O), Right of Occupancy (R of O), or Deed of Assignment. Confirm the seller''s identity matches. Run a perfection check at the Lands Registry.</p><h3>Step 3: Inspect — twice</h3><p>Once during the day, once after dark. Test taps, switches, the borehole, the generator. Speak to neighbours.</p><h3>Step 4: Get the agreement right</h3><p>Don''t accept verbal promises. Everything material must be in writing. A good lawyer is the cheapest part of this transaction.</p><p><em>Every Propabridge listing is verified before it goes live — title documents are visible before you even call.</em></p>',
   'https://storage.googleapis.com/propabridge-listings-us/blogs/first-time-homebuyer.jpg',
   'PROPABRIDGE TEAM',
   NULL, TRUE, '2026-02-20'::timestamp),

  ('the-7-documents-you-must-see-before-paying-rent-on-any-nigerian-property',
   'The 7 Documents You Must See Before Paying Rent on Any Nigerian Property',
   'GUIDE',
   'Most rental scams in Nigeria succeed because the tenant pays before verifying. These are the seven documents you must demand before any money changes hands.',
   '<p>Most rental scams succeed for one reason: the tenant pays before verifying. Here are the seven documents that protect you — every single one is non-negotiable.</p><ol><li><strong>Title document</strong> — C of O, R of O, or Deed of Assignment proving the landlord owns the property.</li><li><strong>Landlord ID</strong> — government-issued, matched against the title.</li><li><strong>Tenancy agreement</strong> — full draft, read before payment.</li><li><strong>Receipt of last rent</strong> — proves the property isn''t double-let.</li><li><strong>PHCN bill</strong> — confirms the address is real and current.</li><li><strong>Utility / service charge statement</strong> — exposes hidden recurring costs.</li><li><strong>Agency authorisation letter</strong> — if you''re going through an agent, demand the landlord''s written authorisation.</li></ol><p>If a landlord or agent cannot produce any of these on demand, walk. There is always another flat.</p>',
   'https://storage.googleapis.com/propabridge-listings-us/blogs/property-documents.jpg',
   'PROPABRIDGE TEAM',
   NULL, TRUE, '2026-02-15'::timestamp),

  ('why-inspection-fees-are-exploitative-and-why-we-banned-them',
   'Why Inspection Fees Are Exploitative — and Why We Banned Them',
   'NEWS',
   'Inspection fees are a uniquely Nigerian tax on hope. We banned them on Propabridge because nobody should pay to find out a listing is fake.',
   '<p>Inspection fees are a tax on hope. They are charged by agents who know that 90% of viewings produce no transaction, and they have decided that the prospective tenant — not the landlord — should subsidise their time.</p><p>The result is predictable: agents have a financial incentive to schedule as many viewings as possible, regardless of whether the listing is genuinely available, accurately described, or even real.</p><p>We banned inspection fees on Propabridge from day one. Every viewing through our platform is free for the customer. Agents are paid on transactions, not on hope. The market quietly works better.</p>',
   'https://storage.googleapis.com/propabridge-listings-us/blogs/no-inspection-fees.jpg',
   'PROPABRIDGE TEAM',
   NULL, TRUE, '2026-01-30'::timestamp)
ON CONFLICT (slug) DO NOTHING;
