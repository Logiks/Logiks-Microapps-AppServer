//Admin endpoints for managing worker nodes, forwards to the worker.* services of one worker
//  GET  /api/admin/workers
//  GET  /api/admin/workers/node/stats?nodeID=worker-...
//  POST /api/admin/workers/files/putFile   { nodeID, plugin, file, content }

"use strict";

const READ = [
	"node.info", "node.stats", "node.healthCheck", "node.processInfo", "node.jobs", "node.listPlugins",
	"files.listFiles", "files.getFile", "files.getVers",
	"dev.analyseQueries", "dev.logs"
];
const WRITE = [
	"node.restart",
	"files.putFile", "files.deleteFile", "files.revertFile",
	"dev.validatePlugin", "dev.validateAll"
];

module.exports = {
	name: "admin.workers",

	hooks: {
		before: {
			"*": function(ctx) {
				if(!_isPlatformAdmin(ctx.meta.user)) {
					throw new LogiksError("Platform admin access only", 403, "FORBIDDEN_PLATFORM_ADMIN_ONLY");
				}
			}
		}
	},

	actions: {
		list: {
			rest: { method: "GET", path: "/" },
			async handler(ctx) {
				return listWorkers(ctx);
			}
		},
		read: {
			rest: { method: "GET", path: "/:group/:cmd" },
			params: { group: "string", cmd: "string", nodeID: "string" },
			async handler(ctx) {
				return forward(ctx, READ);
			}
		},
		write: {
			rest: { method: "POST", path: "/:group/:cmd" },
			params: { group: "string", cmd: "string", nodeID: "string" },
			async handler(ctx) {
				return forward(ctx, WRITE);
			}
		}
	}
};

async function listWorkers(ctx) {
	const nodes = await ctx.call("$node.list");
	return nodes.filter(n => n.available && n.id.startsWith("worker-")).map(n => n.id);
}

async function forward(ctx, allowed) {
	const { group, cmd, nodeID, ...params } = ctx.params;
	const command = `${group}.${cmd}`;

	if(!allowed.includes(command)) {
		throw new LogiksError("Unknown worker command", 404, "UNKNOWN_COMMAND");
	}
	if(!(await listWorkers(ctx)).includes(nodeID)) {
		throw new LogiksError("Worker not found", 404, "WORKER_NOT_FOUND");
	}

	//no retries, so a change is never applied twice
	return ctx.call(`worker.${command}`, params, { nodeID, retries: 0 });
}