// The configuration the gateways are running with. Platform admins only.
//
//   get      the effective config (config.json plus what the server added), secrets hidden
//   update   changes a setting which is safe to change while running (see CHANGEABLE)
//
// A change is applied on all gateways at once, but only in memory: config.json is not touched, so a restart
// brings the old value back. To keep a change, edit config.json. Workers read their own config and are not changed.

"use strict";

// What can be changed while running, and the type each one must have
const CHANGEABLE = {
	debug: "boolean",
	log_requests: "boolean",
	log_sql: "boolean"
};

const SECRET = /secret|password|passwd|pass$|token|key|salt|credential|private|auth|dsn|uri$|url$/i;
const MAX_DEPTH = 6;

// Copy of the config where the value of every secret-looking name is hidden
function mask(value, name = "", depth = 0) {
	if (value === null || value === undefined) return value;
	if (depth > MAX_DEPTH) return "(too deep)";
	if (Array.isArray(value)) return value.map(v => mask(v, name, depth + 1));
	if (typeof value === "object") {
		const out = {};
		for (const [k, v] of Object.entries(value)) out[k] = mask(v, k, depth + 1);
		return out;
	}
	if (typeof value === "function") return "(function)";

	return SECRET.test(name) && value !== "" && typeof value !== "boolean" ? "********" : value;
}

module.exports = {
	name: "admin.config",

	actions: {
		get: {
			rest: {
				method: "GET",
				path: "/"
			},
			async handler(ctx) {
				await ctx.call("admin.verifyAdmin", { level: "platform" });

				return {
					status: "ok",
					node: this.broker.nodeID,
					environment: process.env.NODE_ENV,
					version: CONFIG.VERSION,
					changeable: CHANGEABLE,
					config: mask(CONFIG)
				};
			}
		},

		update: {
			rest: {
				method: "POST",
				path: "/update"
			},
			params: {
				key: { type: "enum", values: Object.keys(CHANGEABLE) },
				value: "any"
			},
			async handler(ctx) {
				await ctx.call("admin.verifyAdmin", { level: "platform" });

				const { key, value } = ctx.params;
				if (typeof value !== CHANGEABLE[key]) {
					throw new LogiksError(`${key} must be a ${CHANGEABLE[key]}`, 400, "INVALID_VALUE", { key });
				}

				const before = CONFIG[key];
				ctx.broker.broadcast("admin.config.changed", { key, value });
				_WORKERS.audit(ctx, "ADMIN_CONFIG_CHANGED", "config", key, { before, after: value });

				return { status: "success", key, before, after: value, persisted: false };
			}
		}
	},

	events: {
		// Every gateway applies it, so they stay the same
		"admin.config.changed"(ctx) {
			const { key, value } = ctx.params;
			if (CHANGEABLE[key] && typeof value === CHANGEABLE[key]) CONFIG[key] = value;
		}
	}
};
