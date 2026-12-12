// Plugins on the workers of the cluster.
//
// A plugin lives on a worker, so every action that changes or reads a plugin's files names the worker (nodeId).
// Listing asks all workers and groups the answers by plugin.
//
//   Who can use it : tenant admins see the list (names, versions, descriptions).
//                    Everything else is platform admin only, because a plugin is shared by every tenant.
//   Where the work is done : the workers (worker.node, worker.files, worker.plugins). Validation is in admin.dev.
//                    Versioning of changed files is kept by the worker, in its temp/files/.
//
// Changes to api.js, routes.json, logiks.json and menus, and new, renamed or deleted plugins, are read by the
// worker when it starts. The worker says so with restartRequired: true. Restart it with admin.nodes.restart.

"use strict";

const FILE_AREA = "plugins";

module.exports = {
	name: "admin.plugins",

	actions: {
		// All plugins of all workers, one entry per plugin with the workers that have it
		list: {
			rest: {
				method: "GET",
				path: "/"
			},
			async handler(ctx) {
				const level = await ctx.call("admin.verifyAdmin", { level: "tenant" });

				const plugins = {};
				const unreachable = [];

				for (const nodeId of await _WORKERS.workerIds(ctx)) {
					try {
						const result = await ctx.call("worker.node.listPlugins", {}, { nodeID: nodeId });

						result.plugins.forEach(p => {
							plugins[p.name] = plugins[p.name] || { name: p.name, description: p.description, nodes: [] };
							plugins[p.name].nodes.push({ nodeId, version: p.version, problem: p.problem, routes: p.routes });
						});
					} catch (err) {
						unreachable.push({ nodeId, message: err.message });
					}
				}

				const list = Object.values(plugins).sort((a, b) => a.name.localeCompare(b.name));

				// A tenant admin only sees what the plugin is, not where it runs
				if (level === "tenant") {
					return list.map(p => ({ name: p.name, description: p.description, version: p.nodes[0].version }));
				}

				return { plugins: list, unreachable };
			}
		},

		// Every plugin folder of every worker, switched on and off, with size, where it came from and its git state.
		// For the plugin catalog. list is the shorter view, grouped by plugin.
		catalog: {
			rest: {
				method: "GET",
				path: "/catalog"
			},
			params: { nodeId: { type: "string", optional: true } },
			async handler(ctx) {
				const answers = await _WORKERS.callWorkers(ctx, "worker.plugins.list", {});

				return {
					workers: answers.map(a => ({ nodeId: a.nodeId, error: a.error, plugins: a.result?.plugins || [] })),
					plugins: answers.flatMap(a => (a.result?.plugins || []).map(p => ({ ...p, nodeId: a.nodeId })))
				};
			}
		},

		// Switches a plugin off (its folder becomes z_<name>) or on again. Files stay, nothing is restarted.
		enable: {
			rest: {
				method: "POST",
				path: "/enable"
			},
			params: { nodeId: "string", plugin: "string" },
			async handler(ctx) {
				return await _WORKERS.callWorker(ctx, "worker.plugins.enable", { plugin: ctx.params.plugin });
			}
		},

		disable: {
			rest: {
				method: "POST",
				path: "/disable"
			},
			params: { nodeId: "string", plugin: "string" },
			async handler(ctx) {
				return await _WORKERS.callWorker(ctx, "worker.plugins.disable", { plugin: ctx.params.plugin });
			}
		},

		// One plugin on one worker
		info: {
			rest: {
				method: "GET",
				path: "/info"
			},
			params: {
				nodeId: "string",
				plugin: "string"
			},
			async handler(ctx) {
				return await _WORKERS.callWorker(ctx, "worker.plugins.info", { plugin: ctx.params.plugin });
			}
		},

		// Tables of the plugin, from its dbschema
		tables: {
			rest: {
				method: "GET",
				path: "/tables"
			},
			params: {
				nodeId: "string",
				plugin: "string"
			},
			async handler(ctx) {
				return await _WORKERS.callWorker(ctx, "worker.plugins.dbTables", { plugin: ctx.params.plugin });
			}
		},

		// ------- Files of a plugin -------

		files: {
			rest: {
				method: "GET",
				path: "/files"
			},
			params: {
				nodeId: "string",
				plugin: "string"
			},
			async handler(ctx) {
				return await _WORKERS.callWorker(ctx, "worker.files.listFiles", { area: FILE_AREA, plugin: ctx.params.plugin });
			}
		},

		getFile: {
			rest: {
				method: "GET",
				path: "/file"
			},
			params: {
				nodeId: "string",
				plugin: "string",
				file: "string",
				encoding: { type: "enum", values: ["utf8", "base64"], optional: true }
			},
			async handler(ctx) {
				const { plugin, file, encoding } = ctx.params;
				return await _WORKERS.callWorker(ctx, "worker.files.getFile", { area: FILE_AREA, plugin, file, encoding });
			}
		},

		// Adds a file or replaces it. The worker keeps the old content as a version.
		putFile: {
			rest: {
				method: "POST",
				path: "/file"
			},
			params: {
				nodeId: "string",
				plugin: "string",
				file: "string",
				content: "string",
				encoding: { type: "enum", values: ["utf8", "base64"], optional: true }
			},
			async handler(ctx) {
				const { plugin, file, content, encoding } = ctx.params;
				return await _WORKERS.callWorker(ctx, "worker.files.putFile", { area: FILE_AREA, plugin, file, content, encoding });
			}
		},

		deleteFile: {
			rest: {
				method: "POST",
				path: "/file/delete"
			},
			params: {
				nodeId: "string",
				plugin: "string",
				file: "string"
			},
			async handler(ctx) {
				const { plugin, file } = ctx.params;
				return await _WORKERS.callWorker(ctx, "worker.files.deleteFile", { area: FILE_AREA, plugin, file });
			}
		},

		versions: {
			rest: {
				method: "GET",
				path: "/versions"
			},
			params: {
				nodeId: "string",
				plugin: "string",
				file: "string"
			},
			async handler(ctx) {
				const { plugin, file } = ctx.params;
				return await _WORKERS.callWorker(ctx, "worker.files.getVers", { area: FILE_AREA, plugin, file });
			}
		},

		revertFile: {
			rest: {
				method: "POST",
				path: "/file/revert"
			},
			params: {
				nodeId: "string",
				plugin: "string",
				file: "string",
				version: "string"
			},
			async handler(ctx) {
				const { plugin, file, version } = ctx.params;
				return await _WORKERS.callWorker(ctx, "worker.files.revertFile", { area: FILE_AREA, plugin, file, version });
			}
		},

		// ------- The plugin as a whole -------

		copy: {
			rest: {
				method: "POST",
				path: "/copy"
			},
			params: {
				nodeId: "string",
				plugin: "string",
				to: "string"
			},
			async handler(ctx) {
				return await _WORKERS.callWorker(ctx, "worker.plugins.copy", { plugin: ctx.params.plugin, to: ctx.params.to });
			}
		},

		// Rename. Naming a plugin z_<name> switches it off.
		move: {
			rest: {
				method: "POST",
				path: "/move"
			},
			params: {
				nodeId: "string",
				plugin: "string",
				to: "string"
			},
			async handler(ctx) {
				return await _WORKERS.callWorker(ctx, "worker.plugins.move", { plugin: ctx.params.plugin, to: ctx.params.to });
			}
		},

		// The worker keeps the deleted plugin, so it can be restored
		delete: {
			rest: {
				method: "POST",
				path: "/delete"
			},
			params: {
				nodeId: "string",
				plugin: "string"
			},
			async handler(ctx) {
				return await _WORKERS.callWorker(ctx, "worker.plugins.delete", { plugin: ctx.params.plugin });
			}
		},

		deleted: {
			rest: {
				method: "GET",
				path: "/deleted"
			},
			params: {
				nodeId: "string"
			},
			async handler(ctx) {
				return await _WORKERS.callWorker(ctx, "worker.plugins.listDeleted", {});
			}
		},

		restore: {
			rest: {
				method: "POST",
				path: "/restore"
			},
			params: {
				nodeId: "string",
				deleted: "string",
				to: { type: "string", optional: true }
			},
			async handler(ctx) {
				const { deleted, to } = ctx.params;
				return await _WORKERS.callWorker(ctx, "worker.plugins.restore", { deleted, to });
			}
		}
	}
};
