/**
 * 20261203000009 — campaign numbers (3 Dec 26).
 *
 * Marketing Settings has offered "Campaign prefix" and "Next number" since June,
 * but campaigns had no number column, so neither setting did anything. Adds
 * marketing_campaigns.campaign_code, numbers existing campaigns in creation
 * order from each company's settings, and advances campaign_next past them.
 * New campaigns take the next number in POST /marketing/campaigns.
 */
export async function up(knex) {
  await knex.raw(`ALTER TABLE marketing_campaigns ADD COLUMN IF NOT EXISTS campaign_code TEXT`);
  await knex.raw(`
    WITH s AS (
      SELECT c.id, c.company_id,
             COALESCE(ms.campaign_prefix, 'CAMP') AS prefix,
             COALESCE(ms.campaign_next, 1001) - 1
               + ROW_NUMBER() OVER (PARTITION BY c.company_id ORDER BY c.created_at, c.id) AS n
        FROM marketing_campaigns c
        LEFT JOIN marketing_settings ms ON ms.company_id = c.company_id
       WHERE c.campaign_code IS NULL)
    UPDATE marketing_campaigns c SET campaign_code = s.prefix || '-' || s.n FROM s WHERE s.id = c.id`);
  await knex.raw(`
    UPDATE marketing_settings ms SET campaign_next = GREATEST(ms.campaign_next,
      COALESCE((SELECT MAX(NULLIF(regexp_replace(c.campaign_code, '^.*-', ''), '')::int) + 1
                  FROM marketing_campaigns c
                 WHERE c.company_id = ms.company_id AND c.campaign_code ~ '-[0-9]+$'), ms.campaign_next))`);
  await knex.raw(`CREATE UNIQUE INDEX IF NOT EXISTS uq_marketing_campaigns_code
    ON marketing_campaigns(company_id, campaign_code) WHERE campaign_code IS NOT NULL`);
}

export async function down(knex) {
  await knex.raw(`DROP INDEX IF EXISTS uq_marketing_campaigns_code`);
  await knex.raw(`ALTER TABLE marketing_campaigns DROP COLUMN IF EXISTS campaign_code`);
}
