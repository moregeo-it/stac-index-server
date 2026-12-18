-- Indexes for the crawler's hot lookups.
--
-- idx_collection_source_url: the crawler checks for every collection URL
-- whether it was already refreshed in the current crawl cycle
-- (isCollectionUrlCrawled: WHERE source_url = $1 AND updated_at >= ...).
-- Without this index each check is a sequential scan over the whole
-- collection table, which gets slower as the table grows.
--
-- idx_crawllog_collection_catalog_id: the crawler claims queue batches per
-- catalog in id order (claimCollectionQueueBatch: WHERE crawllog_catalog_id =
-- ANY(...) AND id > $1 ORDER BY id). Without it Postgres walks the primary key
-- and filters out the rows of all other catalogs.
--
-- All statements are idempotent, so this script can also be run manually
-- against an existing database. On a live database create the indexes with
-- CREATE INDEX CONCURRENTLY instead, so crawler and API are not blocked.

CREATE INDEX IF NOT EXISTS idx_collection_source_url ON collection (source_url);

CREATE INDEX IF NOT EXISTS idx_crawllog_collection_catalog_id ON crawllog_collection (crawllog_catalog_id, id);
