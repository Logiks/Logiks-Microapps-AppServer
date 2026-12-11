// Calling actions on the workers (worker.node, worker.files, ...) from the admin services.
// Loaded with the other helpers, so it is available everywhere as _WORKERS.

"use strict";

// Ids of the workers which are online
async function workerIds(ctx) {
	const nodes = await ctx.call("$node.list");
	return nodes.filter(n => n.available && n.id.startsWith("worker-")).map(n => n.id);
}

// Runs an action on the worker named by ctx.params.nodeId. Platform admins only.
async function callWorker(ctx, action, params) {
	await ctx.call("admin.verifyAdmin", { level: "platform" });

	const nodeId = ctx.params.nodeId;
	if (!(await workerIds(ctx)).includes(nodeId)) {
		throw new LogiksError("Worker not found or offline", 404, "WORKER_NOT_FOUND");
	}

	return await ctx.call(action, params, { nodeID: nodeId });
}

// Runs an action on the worker named by ctx.params.nodeId, or on all online workers when it is left out.
// Platform admins only. One worker failing does not stop the others: its entry has an error instead of a result.
async function callWorkers(ctx, action, params) {
	await ctx.call("admin.verifyAdmin", { level: "platform" });

	const online = await workerIds(ctx);
	const wanted = ctx.params.nodeId;

	if (wanted && !online.includes(wanted)) {
		throw new LogiksError("Worker not found or offline", 404, "WORKER_NOT_FOUND");
	}

	const results = [];
	for (const nodeId of (wanted ? [wanted] : online)) {
		try {
			results.push({ nodeId, result: await ctx.call(action, params, { nodeID: nodeId }) });
		} catch (err) {
			results.push({ nodeId, error: err.message });
		}
	}

	return results;
}

// For admin actions which work on files of the gateway itself (admin.files, admin.apps, admin.media).
// Each gateway has its own copy of these files, so the caller may name the gateway in nodeId.
// Runs work() here when nodeId is left out or is this node, otherwise the same action runs on that gateway.
async function onGateway(ctx, work) {
	const nodeId = ctx.params.nodeId;
	if (!nodeId || nodeId === ctx.broker.nodeID) return work();

	const nodes = await ctx.call("$node.list");
	if (!nodes.some(n => n.available && n.id === nodeId && n.id.startsWith("gateway-"))) {
		throw new LogiksError("Gateway not found or offline", 404, "GATEWAY_NOT_FOUND");
	}

	// The other gateway runs this same action, and checks the caller again
	return await ctx.call(ctx.action.name, ctx.params, { nodeID: nodeId });
}

module.exports = {
	onGateway,
	workerIds,
	callWorker,
	callWorkers
};
