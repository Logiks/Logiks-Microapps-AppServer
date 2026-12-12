// Updates of plugins which were installed from a git repository (their folder has its own .git).
// Platform admins only.
//
//   check      fetches from the remote and says which plugins are behind, with the new commits
//   apply      brings one plugin up to date: fast-forward, requirements, database changes, load.
//              If anything fails, the plugin goes back to the commit it had and the error says rolledBack
//   rollback   puts a plugin back to a commit (the "from" commit of an apply)
//
// A plugin with uncommitted changes is not updated, and local commits are never merged over.
// The worker must run with ENABLE_PLUGIN_INSTALL=true and ENABLE_FILE_EDIT=true.

"use strict";

module.exports = {
	name: "admin.plugins.updates",

	actions: {
		check: {
			rest: {
				method: "POST",
				path: "/check"
			},
			params: { nodeId: { type: "string", optional: true }, plugin: { type: "string", optional: true } },
			async handler(ctx) {
				const answers = await _WORKERS.callWorkers(ctx, "worker.install.gitCheck", { plugin: ctx.params.plugin });

				const workers = answers.map(a => ({ nodeId: a.nodeId, error: a.error, plugins: a.result?.plugins || [] }));
				const behind = workers.flatMap(w => w.plugins.filter(p => p.behind > 0).map(p => ({ nodeId: w.nodeId, plugin: p.plugin, behind: p.behind })));

				return { updatesAvailable: behind.length, behind, workers };
			}
		},

		apply: {
			rest: {
				method: "POST",
				path: "/apply"
			},
			params: { nodeId: "string", plugin: "string" },
			async handler(ctx) {
				return await _WORKERS.callWorker(ctx, "worker.install.gitUpdate", { plugin: ctx.params.plugin });
			}
		},

		rollback: {
			rest: {
				method: "POST",
				path: "/rollback"
			},
			params: { nodeId: "string", plugin: "string", commit: "string" },
			async handler(ctx) {
				return await _WORKERS.callWorker(ctx, "worker.install.gitRollback", { plugin: ctx.params.plugin, commit: ctx.params.commit });
			}
		}
	}
};
