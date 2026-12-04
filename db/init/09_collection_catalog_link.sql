-- Links every collection to the registered catalog/API it was crawled from.
--
-- collection.crawllog_catalog_id is written by the crawler for every collection
-- it saves. crawllog_catalog holds the slug and URL of the catalog/API (taken
-- from the STAC Index "catalogs" list), so the API can list the collections of
-- a registered catalog without guessing from stac_id or source_url
-- (see GET /index/catalogs/{slug}).
--
-- ON DELETE SET NULL: clearing the crawl log (fresh start) must not delete
-- collections; the link is written again on the next crawl.
--
-- All statements are idempotent, so this script can also be run manually
-- against an existing database (see README.md).

ALTER TABLE collection
    ADD COLUMN IF NOT EXISTS crawllog_catalog_id INTEGER;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'collection_crawllog_catalog_id_fkey'
    ) THEN
        ALTER TABLE collection
            ADD CONSTRAINT collection_crawllog_catalog_id_fkey
            FOREIGN KEY (crawllog_catalog_id) REFERENCES crawllog_catalog(id) ON DELETE SET NULL;
    END IF;
END
$$;

CREATE INDEX IF NOT EXISTS idx_collection_crawllog_catalog_id ON collection (crawllog_catalog_id);

-- Backfill for collections crawled before this column existed.
-- Only unambiguous cases: the crawler generates stac_id as "<slug>_<collection id>"
-- (slugs contain only a-z, 0-9 and "-"). All other collections are linked on
-- their next crawl; until then the API falls back to matching source_url.
UPDATE collection c
SET crawllog_catalog_id = (
    SELECT MIN(cl.id)
    FROM crawllog_catalog cl
    WHERE cl.slug IS NOT NULL AND starts_with(c.stac_id, cl.slug || '_')
)
WHERE c.crawllog_catalog_id IS NULL
  AND c.stac_id IS NOT NULL
  AND EXISTS (
    SELECT 1
    FROM crawllog_catalog cl
    WHERE cl.slug IS NOT NULL AND starts_with(c.stac_id, cl.slug || '_')
  );
