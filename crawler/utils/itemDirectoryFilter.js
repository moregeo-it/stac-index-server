/**
 * @fileoverview Skips STAC Items that a static catalog links as rel="child"
 *
 * Some static catalogs (e.g. the PGC ArcticDEM/REMA strips) link hundreds of thousands of Items
 * with rel="child" instead of rel="item". The crawler follows every child link, so it downloaded
 * each Item although Items never contain collections.
 *
 * Such Items lie side by side in one directory (…/s75e164/SETSM_….json). The filter groups queued
 * URLs by directory and lets only a few "probe" URLs of an unknown directory through; the rest of
 * that directory waits. If every probe turns out to be an Item, the waiting URLs and all URLs of
 * that directory found later are dropped without being requested. As soon as a probe returns a
 * Catalog or Collection, the directory is crawled normally.
 *
 * Catalogs in the usual layout (one child per subdirectory) are not affected: each directory holds
 * only one URL, which is always let through.
 * @module utils/itemDirectoryFilter
 */

import { createHash } from 'node:crypto';

/** Number of URLs of an unknown directory that are requested before the rest of it is let through */
export const DEFAULT_PROBES = 3;

/**
 * Directory of a URL (everything up to the last "/" of the path), used as group key
 * @param {string} url
 * @returns {string}
 */
export function directoryOf(url) {
    const withoutQuery = String(url).split(/[?#]/)[0];
    const slash = withoutQuery.lastIndexOf('/');
    return slash >= 0 ? withoutQuery.slice(0, slash + 1) : withoutQuery;
}

/**
 * Compact key for a directory (12 base64 chars): large sources have hundreds of thousands of them
 * @param {string} url
 * @returns {string}
 */
function directoryKey(url) {
    return createHash('sha1').update(directoryOf(url)).digest('base64').slice(0, 12);
}

const PROBING = 'probing';
const ITEMS = 'items';

export class ItemDirectoryFilter {
    /**
     * @param {Object} [options]
     * @param {number} [options.probes] - URLs per unknown directory requested before deciding
     */
    constructor({ probes = DEFAULT_PROBES } = {}) {
        this.probes = Math.max(1, probes);
        /** Directories still being probed or known to hold Items, by directoryKey() */
        /** @type {Map<string, {state: string, probes: number, resolved: number, items: number, deferred: Array<Object>}>} */
        this.dirs = new Map();
        /** Directories that are crawled normally (only the key, they need no state) */
        this.openDirs = new Set();
        this.skipped = 0;
        this.itemDirectories = 0;
    }

    /**
     * Decide what to do with a queued URL
     * @param {Object} entry - Queue entry, must have a url property
     * @returns {'add'|'skip'|'defer'} add: request it now; skip: drop it without a request;
     *   defer: keep it until the probes of its directory are resolved (see resolve())
     */
    admit(entry) {
        const key = directoryKey(entry.url);
        if (this.openDirs.has(key)) return 'add';
        let dir = this.dirs.get(key);
        if (!dir) {
            dir = { state: PROBING, probes: 0, resolved: 0, items: 0, deferred: [] };
            this.dirs.set(key, dir);
        }

        if (dir.state === ITEMS) {
            this.skipped++;
            return 'skip';
        }
        if (dir.probes < this.probes) {
            dir.probes++;
            return 'add';
        }
        dir.deferred.push(entry);
        return 'defer';
    }

    /**
     * Report what a requested URL turned out to be
     * @param {string} url
     * @param {'item'|'stac'|'failed'} kind - item: a STAC Item; stac: a Catalog, Collection or
     *   collections response; failed: no usable answer
     * @returns {{release: Array<Object>, drop: Array<Object>}} Deferred entries to request now
     *   (release) or to remove from the queue without a request (drop)
     */
    resolve(url, kind) {
        const none = { release: [], drop: [] };
        const key = directoryKey(url);
        const dir = this.dirs.get(key);
        if (!dir || dir.state !== PROBING) return none;

        dir.resolved++;
        if (kind === 'stac') return this.#open(key, dir);

        if (kind === 'item') dir.items++;
        if (dir.items >= this.probes) {
            dir.state = ITEMS;
            this.itemDirectories++;
            const drop = dir.deferred;
            dir.deferred = [];
            this.skipped += drop.length;
            return { release: [], drop };
        }

        // All probes answered without a decision (some failed): crawl the directory normally
        if (dir.probes >= this.probes && dir.resolved >= dir.probes) return this.#open(key, dir);
        return none;
    }

    #open(key, dir) {
        this.dirs.delete(key);
        this.openDirs.add(key);
        return { release: dir.deferred, drop: [] };
    }

    /**
     * Forget probes and deferred entries that did not finish in the current round (the crawler of
     * that round is gone). Deferred entries are still in the DB queue and are claimed again.
     * Decided directories are kept.
     */
    resetRound() {
        for (const dir of this.dirs.values()) {
            if (dir.state !== PROBING) continue;
            dir.probes = dir.resolved;
            dir.deferred = [];
        }
    }

    /** Number of entries waiting for the probes of their directory */
    get deferredCount() {
        let count = 0;
        for (const dir of this.dirs.values()) count += dir.deferred.length;
        return count;
    }
}
