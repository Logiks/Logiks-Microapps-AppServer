// The PM2 processes on the hosts of the gateways, for the cluster and fleet control panels.
// Platform admins only.
//
//   list      the processes of every gateway host: status, CPU, memory, uptime, restarts, instances
//   control   restart, reload, stop, start or scale one process, on the host of one gateway
//
// PM2 runs once on each host and sees all of its processes, workers included. A host which has no gateway is
// not seen from here: its workers show through admin.nodes. It works only when the pm2 command is installed.
// This gateway's own process cannot be stopped from here, that would end the API which answers the request.

"use strict";

const os = require("os");
const { execFile } = require("child_process");

const ACTIONS = ["restart", "reload", "stop", "start", "scale"];
const MAX_INSTANCES = 32;

function pm2(args) {
	return new Promise((resolve, reject) => {
		execFile("pm2", args, { timeout: 20000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
			if (err) return reject(new Error(err.code === "ENOENT" ? "pm2 is not installed on this host" : (stderr || err.message).trim().substring(0, 300)));
			resolve(stdout);
		});
	});
}

// One entry per PM2 process name, with its instances
async function processes() {
	const raw = JSON.parse(await pm2(["jlist"]));
	const byName = {};

	for (const p of raw) {
		const env = p.pm2_env || {};
		const g = byName[p.name] || (byName[p.name] = { name: p.name, mode: env.exec_mode, instances: [] });
		g.instances.push({
			id: p.pm_id,
			pid: p.pid,
			status: env.status,
			cpu: p.monit?.cpu,
			memory: p.monit?.memory,
			uptime: env.pm_uptime && env.status === "online" ? Date.now() - env.pm_uptime : 0,
			restarts: env.restart_time,
			self: p.pid === process.pid
		});
	}

	return Object.values(byName).map(g => {
		const live = g.instances.filter(i => i.status === "online");
		return {
			...g,
			count: g.instances.length,
			online: live.length,
			status: live.length === g.instances.length ? "online" : (live.length ? "partial" : g.instances[0].status),
			cpu: Number(live.reduce((a, i) => a + (i.cpu || 0), 0).toFixed(1)),
			memory: live.reduce((a, i) => a + (i.memory || 0), 0),
			restarts: g.instances.reduce((a, i) => a + (i.restarts || 0), 0),
			self: g.instances.some(i => i.self)
		};
	});
}

module.exports = {
	name: "admin.pm2",

	actions: {
		// Runs on a gateway and answers for its host. Called by list and control, not exposed over HTTP.
		local: {
			async handler() {
				const host = { nodeId: this.broker.nodeID, hostname: os.hostname() };
				try {
					return { ...host, available: true, processes: await processes() };
				} catch (err) {
					return { ...host, available: false, error: err.message, processes: [] };
				}
			}
		},

		localControl: {
			params: {
				name: "string",
				action: { type: "enum", values: ACTIONS },
				instances: { type: "number", optional: true, integer: true, min: 1, max: MAX_INSTANCES }
			},
			async handler(ctx) {
				const { name, action, instances } = ctx.params;

				const found = (await processes()).find(p => p.name === name);
				if (!found) throw new LogiksError("Process not found on this host", 404, "PROCESS_NOT_FOUND", { name });
				if (found.self && action === "stop") throw new LogiksError("This gateway cannot stop itself, it answers this request. Use restart.", 409, "SELF_STOP");

				if (action === "scale") {
					if (!instances) throw new LogiksError("instances is needed to scale", 400, "INSTANCES_REQUIRED");
					if (found.mode !== "cluster_mode" && found.mode !== "cluster") throw new LogiksError("Only processes in cluster mode can be scaled", 409, "NOT_CLUSTER_MODE");
					await pm2(["scale", name, String(instances)]);
				} else {
					await pm2([action, name]);
				}

				return { status: "success", name, action };
			}
		},

		list: {
			rest: {
				method: "GET",
				path: "/"
			},
			async handler(ctx) {
				await ctx.call("admin.verifyAdmin", { level: "platform" });

				const gateways = (await ctx.call("$node.list")).filter(n => n.available && n.id.startsWith("gateway-"));
				const answers = await Promise.all(gateways.map(async n => {
					try {
						return await ctx.call("admin.pm2.local", {}, { nodeID: n.id, timeout: 25000 });
					} catch (err) {
						return { nodeId: n.id, hostname: n.hostname, available: false, error: err.message, processes: [] };
					}
				}));

				// Gateways on the same host see the same PM2, so one entry per host
				const hosts = [...new Map(answers.map(a => [a.hostname, a])).values()];
				const all = hosts.flatMap(h => h.processes);

				return {
					status: "ok",
					hosts,
					totals: {
						hosts: hosts.length,
						processes: all.length,
						online: all.filter(p => p.status === "online").length,
						errored: all.filter(p => p.status === "errored").length
					}
				};
			}
		},

		control: {
			rest: {
				method: "POST",
				path: "/control"
			},
			params: {
				nodeId: "string",
				name: "string",
				action: { type: "enum", values: ACTIONS },
				instances: { type: "number", optional: true, convert: true, integer: true, min: 1, max: MAX_INSTANCES }
			},
			async handler(ctx) {
				await ctx.call("admin.verifyAdmin", { level: "platform" });

				const { nodeId, ...rest } = ctx.params;
				const node = (await ctx.call("$node.list")).find(n => n.id === nodeId && n.available && n.id.startsWith("gateway-"));
				if (!node) throw new LogiksError("Gateway not found or offline", 404, "NODE_NOT_FOUND", { nodeId });

				const result = await ctx.call("admin.pm2.localControl", rest, { nodeID: nodeId, timeout: 25000 });
				_WORKERS.audit(ctx, "ADMIN_PM2_" + rest.action.toUpperCase(), "pm2", `${nodeId}:${rest.name}`, rest);

				return result;
			}
		}
	}
};
