# STAC Index Database

This component contains the PostgreSQL database setup for STAC Index – a system for managing and searching STAC (SpatioTemporal Asset Catalog) Collections.

## Overview

The database is built on **PostgreSQL 16** with **PostGIS 3.4** for spatial queries. It stores STAC Collections and their metadata with full-text search and spatial indexing.

## Database Structure

### Entity-Relationship Diagram

![ER-Diagram](ER-Diagramm_stacDB.png)

### Tables

#### Crawler Tracking

| Table | Description |
|-------|-------------|
| `crawllog_catalog` | Tracks crawler progress for catalogs. Enables resume after crash. |
| `crawllog_collection` | Tracks crawl status of individual collections with reference to catalog. |

The `crawllog_catalog` table also serves as a mirror of the STAC index and is used for generating STAC IDs.


#### Collections

| Table | Description |
|-------|-------------|
| `collection` | Main metadata of STAC Collections (title, description, spatial/temporal extent, license). Stores complete JSON representation in `full_json`. |
| `collection_summaries` | Statistical summaries (value ranges, sets) for collection properties. |

#### STAC Index

Tables of the STAC Index website ([stacindex.org](https://stacindex.org)), taken over from the original [STAC Index schema](https://github.com/moregeo-it/stac-index/blob/master/database/create.sql) so both systems share one database.

| Table | Description |
|-------|-------------|
| `catalogs` | Catalogs and APIs registered in the STAC Index (url, slug, title, summary, access, `is_api`). |
| `ecosystem` | Software and tools around STAC, with categories and programming language. |
| `tutorials` | Tutorials and learning resources, with tags and language code. |

#### Lookup Tables

| Table | Description |
|-------|-------------|
| `keywords` | Reusable keywords for search. |
| `stac_extensions` | STAC extensions (e.g., EO, SAR, Point Cloud). |
| `providers` | Data providers and organizations. |
| `assets` | Downloadable resources (files, thumbnails, metadata). |

#### Junction Tables (n:n)

| Table | Description |
|-------|-------------|
| `collection_keywords` | Links collections to keywords. |
| `collection_stac_extension` | Links collections to STAC extensions. |
| `collection_providers` | Links collections to providers incl. roles. |
| `collection_assets` | Links collections to assets incl. roles. |

### Extensions

- **PostGIS**: Spatial data types and functions (geometries, bounding boxes)
- **pg_trgm**: Trigram-based text search for fuzzy matching

### Indexes

Optimized indexes for fast queries:

| Type | Usage |
|------|-------|
| **B-Tree** | Title, timestamps, provider names |
| **GIN** | Full-text search (`search_vector`), JSONB fields, asset roles |
| **GIST** | Spatial extent (`spatial_extent`) |

### Triggers

- **`collection_search_vector_update`**: Automatically updates the search vector when collections are modified
- **`collection_keywords_update_vector`**: Updates the search vector when keywords are added/removed

## Quick Start

### Start the Database

```bash
cd ./db/
cp .env.example .env
# Fill in passwords in .env file
docker-compose up
```

### Connection Details

| Parameter | Value |
|-----------|-------|
| Host | choose your server |
| Port | Configurable via `DB_PORT` in `.env` |
| Database | Configurable via `POSTGRES_DB` in `.env` |

## Configuration

### Environment Variables (.env)

| Variable | Description |
|----------|-------------|
| `POSTGRES_DB` | Database name |
| `POSTGRES_USER` | Admin user (superuser) |
| `POSTGRES_PASSWORD` | Admin password |
| `DB_PORT` | External port (host side) |
| `STAC_API_PASSWORD` | Password for API user (read-only access) |
| `STAC_CRAWLER_PASSWORD` | Password for crawler user (read-write access) |

**Important**: Edit the `.env` file, not the `docker-compose.yml`. A template is provided in `.env.example`.

### User Roles

| User | Permissions |
|------|-------------|
| `stac_api` | Read-only access (SELECT) – for the API |
| `stac_crawler` | Full read-write access – for the crawler |

## Initialization Scripts

All scripts in the `./init/` folder are automatically executed on first start in numerical order:

| Script | Description |
|--------|-------------|
| `00_users.sh` | Creates users (`stac_api`, `stac_crawler`) with appropriate permissions |
| `01_extensions.sql` | Installs PostGIS and pg_trgm extensions |
| `02_tables_catalog.sql` | Creates `crawllog_catalog` for crawler tracking |
| `03_tables_collections.sql` | Creates collection tables and lookup tables |
| `04_relation_tables.sql` | Creates junction tables (n:n relationships) |
| `05_indexes.sql` | Creates performance indexes |
| `06_triggers.sql` | Creates triggers for full-text search |
| `07_tables_stac_index.sql` | Creates STAC Index tables (`catalogs`, `ecosystem`, `tutorials`) |
| `08_tables_crawl_cycle.sql` | Creates `crawl_cycle` / `crawl_cycle_source` for the resumable weekly full re-crawl |
| `09_collection_catalog_link.sql` | Adds `collection.crawllog_catalog_id`: the registered catalog/API a collection was crawled from |
| `10_crawler_lookup_indexes.sql` | Indexes for the crawler's lookups: `collection.source_url` and `crawllog_collection (crawllog_catalog_id, id)` |

### Adding the crawler lookup indexes to an existing database

Without them every collection the crawler visits causes a sequential scan over the whole `collection` table, so crawling slows down as the table grows. On a running database create them with `CONCURRENTLY`, which blocks neither crawler nor API (each statement on its own, not inside a transaction):

```bash
docker exec -i stac_db sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB"' <<'SQL'
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_collection_source_url ON collection (source_url);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_crawllog_collection_catalog_id ON crawllog_collection (crawllog_catalog_id, id);
SQL
```

If a concurrent build is interrupted it leaves an `INVALID` index behind: drop it and run the statement again.

### Linking collections to their catalog (existing database)

The crawler stores the catalog/API each collection was crawled from in `collection.crawllog_catalog_id` (references `crawllog_catalog`, which holds the catalog's slug and URL). The API uses it for `GET /index/catalogs/{slug}`. Apply the script to a running database **before** deploying the new crawler, otherwise it fails to save collections:

```bash
docker exec -i stac_db sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB"' < init/09_collection_catalog_link.sql
```

The script is idempotent. It also links existing collections whose `stac_id` has the `<slug>_` prefix. All others are linked on their next crawl; until then the API falls back to matching their `source_url`. Clearing the crawl log sets the link to `NULL` (collections are kept) until the next crawl.

### Adding the crawl cycle tables to an existing database

Required for the crawler scheduler (the default Docker command). `08_tables_crawl_cycle.sql` is idempotent and contains its own grants:

```bash
docker exec -i stac_db sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB"' < init/08_tables_crawl_cycle.sql
```

### Adding the STAC Index tables to an existing database

Init scripts only run on a fresh volume. `07_tables_stac_index.sql` is idempotent, so it can be applied to a running database:

```bash
docker exec -i stac_db sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB"' < init/07_tables_stac_index.sql
```

Grant the API and crawler users access afterwards (on a fresh setup this is handled by the default privileges from `00_users.sh`):

```sql
GRANT SELECT ON catalogs, ecosystem, tutorials TO stac_api;
GRANT SELECT, INSERT, UPDATE, DELETE ON catalogs, ecosystem, tutorials TO stac_crawler;
```

The API user `stac_api` is read-only except for these three tables: the legacy endpoint `POST /add` inserts new submissions (no UPDATE/DELETE). `07_tables_stac_index.sql` grants this itself when the role exists; for reference:

```sql
GRANT INSERT ON catalogs, ecosystem, tutorials TO stac_api;
GRANT USAGE ON SEQUENCE catalogs_id_seq, ecosystem_id_seq, tutorials_id_seq TO stac_api;
```

### Importing existing STAC Index data

Export only the data from the old STAC Index database and load it into this one. Then reset the identity sequences, because the imported rows keep their original ids:

```bash
pg_dump --data-only -t catalogs -t ecosystem -t tutorials <old_db> > stac_index_data.sql
docker exec -i stac_db sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB"' < stac_index_data.sql
```

```sql
SELECT setval(pg_get_serial_sequence('catalogs', 'id'),  COALESCE(MAX(id), 1)) FROM catalogs;
SELECT setval(pg_get_serial_sequence('ecosystem', 'id'), COALESCE(MAX(id), 1)) FROM ecosystem;
SELECT setval(pg_get_serial_sequence('tutorials', 'id'), COALESCE(MAX(id), 1)) FROM tutorials;
```

## Migrations

The `./migrations/` folder contains SQL scripts for schema changes after initial setup. Those are not planed yet, but could be used in the future, when chages to the given database are required.

