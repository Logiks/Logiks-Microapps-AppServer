// Nodes of the cluster (gateways and workers): list, inspect, restart, and the jobs and tasks of the workers.
// Platform admins only.
//
// Everything is read from the broker ($node.*), so it is correct on any gateway and
// in a multi server, multi instance cluster. Nothing is kept in this process.
//
// How a node is restarted: the node exits and PM2 / Docker / Kubernetes starts it again.
//   gateway -> system.selfRestart
//   worker  -> worker.node.restart  (see Microapps-Worker-NodeJS/services/worker/node.service.js)
//              It drains and stops the worker through SIGTERM, and needs PM2 to start it again.

"use strict";

const LOCK_KEY = "admin:nodes:rolling-restart:lock";
const STATUS_KEY = "admin:nodes:rolling-restart:status";

const LOCK_SECONDS = 5 * 60;            // renewed at every step, so a gateway which dies frees the lock within minutes
const STATUS_SECONDS = 24 * 60 * 60;    // how long the result of the last rolling restart is kept
const WAIT_FOR_NODE_MS = 90 * 1000;     // how long we wait for one node to come back
const POLL_MS = 2000;

module.exports = {
	name: "admin.nodes",

	actions: {
		// All nodes of the cluster
		list: {
			rest: {
				method: "GET",
				path: "/"
			},
			params: {
				type: { type: "enum", values: ["gateway", "worker"], optional: true }
			},
			async handler(ctx) {
				await ctx.call("admin.verifyAdmin", { level: "platform" });

				const nodes = await getNodes(ctx);
				const wanted = ctx.params.type;

				return nodes
					.filter(n => !wanted || nodeType(n.id) === wanted)
					.map(summarise);
			}
		},

		// One node, with its live health and the services it runs
		info: {
			rest: {
				method: "GET",
				path: "/info/:nodeId"
			},
			params: {
				nodeId: "string"
			},
			async handler(ctx) {
				await ctx.call("admin.verifyAdmin", { level: "platform" });

				const node = await findNode(ctx, ctx.params.nodeId);
				const info = summarise(node);

				if (!node.available) {
					return { ...info, health: null, services: [] };
				}

				const health = await ctx.call("$node.health", {}, { nodeID: node.id });
				const services = await ctx.call("$node.services", { skipInternal: true, onlyAvailable: true });

				const result = {
					...info,
					health: pickHealth(health),
					services: services.filter(s => s.nodes.includes(node.id)).map(s => s.name)
				};

				// Workers know more about themselves: load, event loop lag, plugin problems
				if (info.type === "worker") {
					result.worker = {
						info: await ctx.call("worker.node.info", {}, { nodeID: node.id }),
						stats: await ctx.call("worker.node.stats", {}, { nodeID: node.id }),
						healthCheck: await ctx.call("worker.node.healthCheck", {}, { nodeID: node.id }),
						process: await ctx.call("worker.node.processInfo", {}, { nodeID: node.id })
					};
				}

				return result;
			}
		},

		// All events of the cluster: who listens to each one (service group) and on which nodes
		events: {
			rest: {
				method: "GET",
				path: "/events"
			},
			async handler(ctx) {
				await ctx.call("admin.verifyAdmin", { level: "platform" });

				const events = await ctx.call("$node.events", { skipInternal: true, onlyAvailable: true, withEndpoints: true });

				return events
					.map(e => ({
						name: e.name,
						group: e.group,
						nodes: (e.endpoints || []).map(p => p.nodeID)
					}))
					.sort((a, b) => a.name.localeCompare(b.name));
			}
		},

		// All services of the cluster, and the nodes each one runs on
		services: {
			rest: {
				method: "GET",
				path: "/services"
			},
			async handler(ctx) {
				await ctx.call("admin.verifyAdmin", { level: "platform" });

				const services = await ctx.call("$node.services", { skipInternal: true, onlyAvailable: true });

				return services.map(s => ({ name: s.name, nodes: s.nodes }));
			}
		},

		// Restart one node
		restart: {
			rest: {
				method: "POST",
				path: "/restart"
			},
			params: {
				nodeId: "string"
			},
			async handler(ctx) {
				await ctx.call("admin.verifyAdmin", { level: "platform" });

				if (await isRollingRestartRunning()) {
					throw new LogiksError("A rolling restart is running, wait for it to finish", 409, "RESTART_IN_PROGRESS");
				}

				const node = await findNode(ctx, ctx.params.nodeId);
				if (!node.available) throw new LogiksError("Node is offline", 409, "NODE_OFFLINE");
				if (!nodeType(node.id)) throw new LogiksError("Only gateway and worker nodes can be restarted", 400, "NODE_NOT_RESTARTABLE");

				_WORKERS.audit(ctx, "ADMIN_NODE_RESTART", "nodes", node.id);
				await sendRestart(ctx.broker, node);

				return { status: "ok", restarting: node.id };
			}
		},

		// Restart many nodes, one after the other, waiting for each to come back before the next.
		// It can take minutes, so it runs in the background: start it here, follow it with restartStatus.
		rollingRestart: {
			rest: {
				method: "POST",
				path: "/rollingRestart"
			},
			params: {
				target: { type: "enum", values: ["all", "workers", "gateways"], optional: true, default: "all" }
			},
			async handler(ctx) {
				await ctx.call("admin.verifyAdmin", { level: "platform" });

				const gotLock = await _CACHE.storeDataEx(LOCK_KEY, ctx.broker.nodeID, LOCK_SECONDS, true);
				if (gotLock !== "OK") {
					throw new LogiksError("A rolling restart is already running", 409, "RESTART_IN_PROGRESS");
				}

				const nodes = await getNodes(ctx);
				const order = restartOrder(nodes, ctx.params.target, ctx.broker.nodeID);

				const status = {
					state: "running",
					target: ctx.params.target,
					startedBy: ctx.meta.user.username,
					startedAt: moment().format("YYYY-MM-DD HH:mm:ss"),
					finishedAt: null,
					steps: order.map(n => ({ nodeId: n.id, status: "pending" }))
				};
				await saveStatus(status);

				_WORKERS.audit(ctx, "ADMIN_ROLLING_RESTART", "nodes", ctx.params.target);

				// No await: the request answers now, the work goes on in the background
				runRollingRestart(ctx.broker, order, status);

				return { status: "ok", message: "Rolling restart started", steps: status.steps.length };
			}
		},

		// Progress, or the result of the last rolling restart
		restartStatus: {
			rest: {
				method: "GET",
				path: "/restartStatus"
			},
			async handler(ctx) {
				await ctx.call("admin.verifyAdmin", { level: "platform" });

				const status = await _CACHE.fetchDataSync(STATUS_KEY, { state: "none" });

				// Running, but nobody holds the lock any more: the gateway which ran it stopped
				if (status.state === "running" && !(await isRollingRestartRunning())) return { ...status, state: "stalled" };
				return status;
			}
		},

		// ------- Long jobs and scheduled tasks of the workers -------
		// Leave out nodeId to ask all workers. Each answer is { nodeId, result } or { nodeId, error }.

		jobs: {
			rest: {
				method: "GET",
				path: "/jobs"
			},
			params: {
				nodeId: { type: "string", optional: true },
				status: { type: "string", optional: true },
				type: { type: "string", optional: true },
				limit: { type: "number", optional: true, convert: true }
			},
			async handler(ctx) {
				const { status, type, limit } = ctx.params;
				return await _WORKERS.callWorkers(ctx, "worker.jobs.list", { status, type, limit });
			}
		},

		job: {
			rest: {
				method: "GET",
				path: "/jobs/get"
			},
			params: {
				nodeId: "string",
				id: "string"
			},
			async handler(ctx) {
				return await _WORKERS.callWorkers(ctx, "worker.jobs.get", { id: ctx.params.id });
			}
		},

		// Starts a job on one worker. Only job types the worker registered with remote: true can be started.
		jobStart: {
			rest: {
				method: "POST",
				path: "/jobs/start"
			},
			params: {
				nodeId: "string",
				type: "string",
				params: { type: "object", optional: true },
				title: { type: "string", optional: true },
				key: { type: "string", optional: true }
			},
			async handler(ctx) {
				const { type, params, title, key } = ctx.params;
				const answers = await _WORKERS.callWorkers(ctx, "worker.jobs.start", { type, params, title, key });

				return answers[0];
			}
		},

		// Cancel, pause, resume or retry one job
		jobControl: {
			rest: {
				method: "POST",
				path: "/jobs/control"
			},
			params: {
				nodeId: "string",
				id: "string",
				command: { type: "enum", values: ["cancel", "pause", "resume", "retry"] }
			},
			async handler(ctx) {
				const answers = await _WORKERS.callWorkers(ctx, `worker.jobs.${ctx.params.command}`, { id: ctx.params.id });

				return answers[0];
			}
		},

		tasks: {
			rest: {
				method: "GET",
				path: "/tasks"
			},
			params: {
				nodeId: { type: "string", optional: true },
				enabled: { type: "boolean", optional: true, convert: true }
			},
			async handler(ctx) {
				return await _WORKERS.callWorkers(ctx, "worker.tasks.list", { enabled: ctx.params.enabled });
			}
		},

		task: {
			rest: {
				method: "GET",
				path: "/tasks/get"
			},
			params: {
				nodeId: "string",
				name: "string"
			},
			async handler(ctx) {
				return await _WORKERS.callWorkers(ctx, "worker.tasks.get", { name: ctx.params.name });
			}
		},

		// Adds or changes a task on one worker (it runs a handler or job type the worker registered with
		// remote: true), or removes one which was added this way. Tasks from logiks.json or code are not touched.
		taskSchedule: {
			rest: {
				method: "POST",
				path: "/tasks/schedule"
			},
			params: {
				nodeId: "string",
				name: "string",
				handler: { type: "string", optional: true },
				longjob: { type: "string", optional: true },
				cron: { type: "string", optional: true },
				every: [{ type: "string", optional: true }, { type: "number", optional: true }],
				at: { type: "string", optional: true },
				tz: { type: "string", optional: true },
				params: { type: "object", optional: true },
				enabled: { type: "boolean", optional: true }
			},
			async handler(ctx) {
				const { nodeId, ...definition } = ctx.params;
				const answers = await _WORKERS.callWorkers(ctx, "worker.tasks.schedule", definition);

				return answers[0];
			}
		},

		taskUnschedule: {
			rest: {
				method: "POST",
				path: "/tasks/unschedule"
			},
			params: {
				nodeId: "string",
				name: "string"
			},
			async handler(ctx) {
				const answers = await _WORKERS.callWorkers(ctx, "worker.tasks.unschedule", { name: ctx.params.name });

				return answers[0];
			}
		},

		// Run now, enable or disable one task
		taskControl: {
			rest: {
				method: "POST",
				path: "/tasks/control"
			},
			params: {
				nodeId: "string",
				name: "string",
				command: { type: "enum", values: ["runNow", "enable", "disable"] }
			},
			async handler(ctx) {
				const answers = await _WORKERS.callWorkers(ctx, `worker.tasks.${ctx.params.command}`, { name: ctx.params.name });

				return answers[0];
			}
		}
	}
};

// ---------------------------------------------------------------------------
// Rolling restart
// ---------------------------------------------------------------------------

// Workers first, then the other gateways, and the gateway that runs this code last,
// because once it restarts it can no longer report progress.
function restartOrder(nodes, target, ownNodeId) {
	const online = nodes.filter(n => n.available);

	const workers = online.filter(n => nodeType(n.id) === "worker");
	const otherGateways = online.filter(n => nodeType(n.id) === "gateway" && n.id !== ownNodeId);
	const thisGateway = online.filter(n => n.id === ownNodeId);

	let order = [];
	if (target !== "gateways") order = order.concat(workers);
	if (target !== "workers") order = order.concat(otherGateways, thisGateway);

	return order;
}

async function runRollingRestart(broker, order, status) {
	try {
		for (const step of status.steps) {
			const node = order.find(n => n.id === step.nodeId);

			// This gateway: close the books first, because nothing can be written after it restarts
			if (node.id === broker.nodeID) {
				step.status = "restarting";
				await finish(status, "done");
				await sendRestart(broker, node);
				return;
			}

			step.status = "restarting";
			await saveStatus(status);

			const familyCount = await countOnline(broker, node);
			await sendRestart(broker, node);

			const back = await waitUntilBack(broker, node, familyCount);
			step.status = back ? "ok" : "timeout";
			await saveStatus(status);

			// Never carry on to the next node when this one did not come back
			if (!back) {
				status.steps.filter(s => s.status === "pending").forEach(s => s.status = "skipped");
				await finish(status, "failed");
				broker.logger.error(`Rolling restart stopped, ${node.id} did not come back`);
				return;
			}
		}

		await finish(status, "done");
	} catch (err) {
		broker.logger.error("Rolling restart failed", err);
		status.error = err.message;
		await finish(status, "failed");
	}
}

async function finish(status, state) {
	status.state = state;
	status.finishedAt = moment().format("YYYY-MM-DD HH:mm:ss");
	await saveStatus(status);
	await _CACHE.deleteKey(LOCK_KEY);
}

async function saveStatus(status) {
	await _CACHE.storeDataEx(STATUS_KEY, status, STATUS_SECONDS);
	await _CACHE.extendKey(LOCK_KEY, LOCK_SECONDS);
}

async function isRollingRestartRunning() {
	return !!(await _CACHE.fetchDataSync(LOCK_KEY, null));
}

// A restarted node gets a new instanceID, and (when the process id is part of the node id) a new id too.
// So it is back when the old instance is gone and the group it belongs to is at full strength again.
async function waitUntilBack(broker, oldNode, familyCount) {
	const deadline = Date.now() + WAIT_FOR_NODE_MS;

	while (Date.now() < deadline) {
		await new Promise(resolve => setTimeout(resolve, POLL_MS));

		const online = (await broker.call("$node.list")).filter(n => n.available);

		const oldInstanceGone = !online.some(n => n.instanceID === oldNode.instanceID);
		const groupComplete = online.filter(n => family(n.id) === family(oldNode.id)).length >= familyCount;

		if (oldInstanceGone && groupComplete) return true;
	}

	return false;
}

async function countOnline(broker, node) {
	const online = (await broker.call("$node.list")).filter(n => n.available);
	return online.filter(n => family(n.id) === family(node.id)).length;
}

async function sendRestart(broker, node) {
	const action = nodeType(node.id) === "gateway" ? "system.selfRestart" : "worker.node.restart";
	await broker.call(action, {}, { nodeID: node.id });
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

async function getNodes(ctx) {
	return await ctx.call("$node.list");
}

async function findNode(ctx, nodeId) {
	const nodes = await getNodes(ctx);
	const node = nodes.find(n => n.id === nodeId);

	if (!node) throw new LogiksError("Node not found", 404, "NODE_NOT_FOUND");
	return node;
}

// gateway-<SERVER_ID>-<host>-<pid>  ->  "gateway"
function nodeType(nodeId) {
	if (nodeId.startsWith("gateway-")) return "gateway";
	if (nodeId.startsWith("worker-")) return "worker";
	return false;
}

// The node id without the trailing process id: all instances of one deployment share it
function family(nodeId) {
	return nodeId.replace(/-\d+$/, "");
}

// What the admin may see of a node.
// The gateway puts the cluster token in its node metadata, so metadata is never passed on as a whole.
function summarise(node) {
	return {
		id: node.id,
		type: nodeType(node.id) || "other",
		available: node.available,
		hostname: node.hostname,
		ips: node.ipList,
		instanceID: node.instanceID,
		offlineSince: node.offlineSince,
		runtime: `${node.client?.type} ${node.client?.langVersion}`,
		color: node.metadata?.color,
		appVersion: node.metadata?.version
	};
}

// Only the health fields that are useful on a dashboard (no network addresses, no process arguments)
function pickHealth(health) {
	return {
		cpu: health.cpu,
		mem: health.mem,
		process: _.pick(health.process, ["pid", "uptime", "memory"]),
		os: _.pick(health.os, ["uptime", "type", "platform", "arch", "release"])
	};
}
