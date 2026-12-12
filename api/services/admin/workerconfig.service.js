// Settings of the workers, kept in lgks_workers and handed to each worker when it starts and when they change.
// Platform admins only. A scope is "global" (every worker) or "node" (the workers started with one NODE_ID, which
// override the global ones). A worker which is told a new value uses it within one heartbeat (10 seconds);
// the ones marked restart are used from its next start.
//
//   get       the settings which can be set, the saved ones per scope, and each worker with what it runs with
//   set       changes settings of one scope, a value of null removes the setting
//   effective what one node would get

"use strict";

const WC = require("../../lib/workerconfig");
const STORE = require("../../lib/workerconfigstore");

// Each setting by name: what type it takes, its limits, whether a change needs a restart
const keyMap = () => Object.fromEntries(Object.entries(WC.KEYS).map(([key, s]) => [key, {
	type: s.type, group: s.group, restart: !!s.restart,
	...(s.min !== undefined ? { min: s.min, max: s.max } : {}),
	description: s.desc
}]));

const keyList = () => Object.entries(WC.KEYS).map(([key, s]) => ({ key, type: s.type, group: s.group, restart: !!s.restart, min: s.min, max: s.max, description: s.desc }));

module.exports = {
	name: "admin.workerconfig",

	actions: {
		get: {
			rest: {
				method: "GET",
				path: "/"
			},
			async handler(ctx) {
				await ctx.call("admin.verifyAdmin", { level: "platform" });

				const rows = await STORE.freshRows();
				const nodes = {};
				for (const [nodeKey, row] of rows) {
					if (nodeKey !== STORE.GLOBAL) nodes[nodeKey] = { values: WC.sanitize(row.config).accepted, editedOn: row.edited_on, editedBy: row.edited_by };
				}

				// Every worker which is online, with what it was told and what it runs with
				const workers = [];
				for (const w of await ctx.call("admin.workerconfig.running")) {
					const want = await STORE.effectiveFor(w.nodeKey);
					workers.push({
						...w,
						expectedRev: want.rev,
						inSync: !!w.config && w.config.rev === want.rev,
						restartRequired: w.config?.restartRequired || [],
						rejected: w.config?.rejected || {}
					});
				}

				return {
					status: "ok",
					keys: keyList(),
					global: { values: WC.sanitize(rows.get(STORE.GLOBAL)?.config).accepted, editedOn: rows.get(STORE.GLOBAL)?.edited_on, editedBy: rows.get(STORE.GLOBAL)?.edited_by },
					nodes,
					workers
				};
			}
		},

		schema: {
			rest: {
				method: "GET",
				path: "/schema"
			},
			async handler(ctx) {
				await ctx.call("admin.verifyAdmin", { level: "platform" });
				return { status: "ok", settings: keyMap() };
			}
		},

		// The workers registered on this cluster (internal, used by get)
		running: {
			async handler(ctx) {
				const nodes = await ctx.call("$node.list");
				const online = new Set(nodes.filter(n => n.available && n.id.startsWith("worker-")).map(n => n.id));
				const out = [];
				for (const key of await _CACHE.listCacheKeys("cluster:worker:*")) {
					const w = await _CACHE.fetchDataSync(key, null);
					if (w && w.nodeID && online.has(w.nodeID)) {
						out.push({ nodeID: w.nodeID, nodeKey: w.nodeKey || "default", host: w.host, pid: w.pid, color: w.color, status: w.status, lastSeen: w.lastSeen, config: w.config || null });
					}
				}
				return out.sort((a, b) => a.nodeID.localeCompare(b.nodeID));
			}
		},

		set: {
			rest: {
				method: "POST",
				path: "/set"
			},
			params: {
				scope: { type: "enum", values: ["global", "node"] },
				nodeKey: { type: "string", optional: true, max: 100 },
				values: { type: "object" }
			},
			async handler(ctx) {
				await ctx.call("admin.verifyAdmin", { level: "platform" });

				const { scope, values } = ctx.params;
				if (scope === "node" && !ctx.params.nodeKey) throw new LogiksError("nodeKey is required for a node", 400, "NODE_KEY_REQUIRED");
				if (scope === "global" && ctx.params.nodeKey) throw new LogiksError("A global change has no nodeKey", 400, "NODE_KEY_NOT_ALLOWED");
				if (!Object.keys(values).length) throw new LogiksError("Nothing to change", 400, "NOTHING_TO_CHANGE");
				if (Object.keys(values).length > Object.keys(WC.KEYS).length) throw new LogiksError("Too many settings", 400, "TOO_MANY");

				const nodeKey = scope === "global" ? STORE.GLOBAL : ctx.params.nodeKey;
				const before = (await STORE.freshRows()).get(nodeKey)?.config || {};
				const now = await STORE.update(ctx, nodeKey, values);

				// Other gateways keep what they read for a few seconds, this makes them read again
				ctx.broker.broadcast("admin.workerconfig.changed", {});
				_WORKERS.audit(ctx, "WORKER_CONFIG_CHANGED", "workerconfig", nodeKey === STORE.GLOBAL ? "global" : nodeKey, { before, changes: values });

				return {
					status: "success",
					scope,
					nodeKey: scope === "node" ? nodeKey : undefined,
					values: now,
					restartRequired: Object.keys(values).filter(k => values[k] !== null && WC.KEYS[k]?.restart)
				};
			}
		},

		effective: {
			rest: {
				method: "GET",
				path: "/effective"
			},
			params: {
				nodeKey: { type: "string", optional: true, max: 100 }
			},
			async handler(ctx) {
				await ctx.call("admin.verifyAdmin", { level: "platform" });

				const nodeKey = ctx.params.nodeKey || "default";
				if (!STORE.NODE_KEY.test(nodeKey)) throw new LogiksError("Invalid node key", 400, "INVALID_NODE_KEY");

				return { status: "ok", nodeKey, ...(await STORE.effectiveFor(nodeKey)) };
			}
		}
	},

	events: {
		"admin.workerconfig.changed"() {
			STORE.invalidate();
		}
	}
};
