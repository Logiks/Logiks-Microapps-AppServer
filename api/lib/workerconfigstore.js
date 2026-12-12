// The worker settings kept in lgks_workers: one row per scope. node_key "*" holds the global settings,
// any other node_key holds those of the workers started with that NODE_ID.
// Read by system.workerConfig / workerHeartbeat (every worker, every 10 seconds) and written by admin.workerconfig.

"use strict";

const WC = require("./workerconfig");

const GLOBAL = "*";
const NODE_KEY = /^[A-Za-z0-9_.-]{1,100}$/;
const CACHE_MS = 5000;

let cached = null;       // { at, rows: Map(node_key -> { config, edited_on, edited_by }) }
let warned = false;

function parse(text) {
	try {
		const value = typeof text === "string" ? JSON.parse(text) : text;
		return value && typeof value === "object" && !Array.isArray(value) ? value : {};
	} catch (e) {
		return {};
	}
}

function invalidate() {
	cached = null;
}

// All rows. A table which is not there yet (or a database which is down) counts as no settings, so workers still start
async function rows() {
	if (cached && Date.now() - cached.at < CACHE_MS) return cached.rows;

	const map = new Map();
	try {
		const found = await _DB.db_selectQ("appdb", "lgks_workers", "node_key, config, edited_on, edited_by", {}, {});
		for (const r of found?.results || []) map.set(r.node_key, { config: parse(r.config), edited_on: r.edited_on, edited_by: r.edited_by });
		warned = false;
	} catch (e) {
		if (!warned) { warned = true; LOGGER.get("server").warn("Worker settings could not be read", { error: e.message }); }
		if (cached) return cached.rows;       // keep what was known
	}
	cached = { at: Date.now(), rows: map };
	return map;
}

async function effectiveFor(nodeKey) {
	const all = await rows();
	const { values, source } = WC.effective(all.get(GLOBAL)?.config, nodeKey && nodeKey !== GLOBAL ? all.get(nodeKey)?.config : null);
	return { values, source, rev: WC.revision(values) };
}

// Sets (or with null removes) settings of one scope. changes: { KEY: value | null }. Returns the settings of the scope now
async function update(ctx, nodeKey, changes) {
	if (nodeKey !== GLOBAL && !NODE_KEY.test(nodeKey)) throw new LogiksError("Invalid node key", 400, "INVALID_NODE_KEY");

	const config = { ...((await freshRows()).get(nodeKey)?.config || {}) };
	for (const [key, value] of Object.entries(changes)) {
		if (value === null) {
			if (!Object.prototype.hasOwnProperty.call(WC.KEYS, key)) throw new LogiksError(`${key} cannot be set from the AppServer`, 400, "INVALID_KEY", { key });
			delete config[key];
			continue;
		}
		try { config[key] = WC.check(key, value); } catch (e) { throw new LogiksError(e.message, 400, "INVALID_VALUE", { key }); }
	}

	const exists = (await freshRows()).has(nodeKey);
	const data = { config: JSON.stringify(config) };
	const saved = exists
		? await _DB.db_updateQ("appdb", "lgks_workers", { ...data, ...MISC.generateDefaultDBRecord(ctx, true) }, { node_key: nodeKey })
		: await _DB.db_insertQ1("appdb", "lgks_workers", { node_key: nodeKey, ...data, ...MISC.generateDefaultDBRecord(ctx, false) });
	if (!saved || saved.status === "error") throw new LogiksError("Worker settings could not be saved", 500, "WORKER_CONFIG_NOT_SAVED");

	invalidate();
	return config;
}

async function freshRows() {
	invalidate();
	return rows();
}

module.exports = { GLOBAL, NODE_KEY, rows, freshRows, effectiveFor, update, invalidate };
