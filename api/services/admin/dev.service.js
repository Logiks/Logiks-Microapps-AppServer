// Development tools for the plugins on the workers: validation, query analysis and logs.
// Platform admins only. The work is done by the workers, in worker.dev.
//
// Leave out nodeId to ask all online workers. Each answer is { nodeId, result } or { nodeId, error },
// so one worker failing does not hide the others.

"use strict";

module.exports = {
	name: "admin.dev",

	actions: {
		// Checks the files, routes and dependencies of one plugin, or of all plugins when plugin is left out.
		// rules are extra checks, for example { type: "file", target: "routes.json", level: "error" }
		validate: {
			rest: {
				method: "POST",
				path: "/validate"
			},
			params: {
				nodeId: { type: "string", optional: true },
				plugin: { type: "string", optional: true },
				rules: { type: "array", optional: true }
			},
			async handler(ctx) {
				const { plugin, rules } = ctx.params;

				if (plugin) return await _WORKERS.callWorkers(ctx, "worker.dev.validatePlugin", { plugin, rules });
				return await _WORKERS.callWorkers(ctx, "worker.dev.validateAll", { rules });
			}
		},

		// Finds risky or heavy queries (select *, no where, SQL built from variables, ...)
		queries: {
			rest: {
				method: "POST",
				path: "/queries"
			},
			params: {
				nodeId: { type: "string", optional: true },
				plugin: { type: "string", optional: true }
			},
			async handler(ctx) {
				return await _WORKERS.callWorkers(ctx, "worker.dev.analyseQueries", { plugin: ctx.params.plugin });
			}
		},

		// Recent lines of the PM2 log files of one worker
		logs: {
			rest: {
				method: "POST",
				path: "/logs"
			},
			params: {
				nodeId: "string",
				limit: { type: "number", optional: true, convert: true },
				search: { type: "string", optional: true }
			},
			async handler(ctx) {
				const { limit, search } = ctx.params;
				const answers = await _WORKERS.callWorkers(ctx, "worker.dev.logs", { limit, search });

				return answers[0];
			}
		}
	}
};
