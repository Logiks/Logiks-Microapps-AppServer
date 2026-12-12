// The network of the cluster: traffic, connections and how the nodes are linked. Platform admins only.
//
//   overview   traffic per second of the last minute (from the monitor samples), request rate, open sockets
//              per node, and the topology (nodes, their services, and the links between them)
//   requests   the latest requests of all gateways: method, path, status, time, size
//
// Traffic is what the gateways received and sent over HTTP, from the Content-Length headers (answers sent in
// chunks are not counted). It is not the traffic of the network card.

"use strict";

const MAX_REQUESTS = 200;

module.exports = {
	name: "admin.network",

	actions: {
		// Runs on each node: open sockets, and packets of the cluster transporter. Not exposed over HTTP.
		local: {
			handler() {
				const stat = this.broker.transit?.stat?.packets || {};
				return {
					nodeId: this.broker.nodeID,
					openSockets: process.getActiveResourcesInfo().filter(r => r === "TCPSocketWrap").length,
					packets: { sent: stat.sent || null, received: stat.received || null }
				};
			}
		},

		overview: {
			rest: {
				method: "GET",
				path: "/"
			},
			async handler(ctx) {
				await ctx.call("admin.verifyAdmin", { level: "platform" });

				const nodes = (await ctx.call("$node.list")).filter(n => n.available);
				const services = await ctx.call("$node.services", { skipInternal: true, onlyAvailable: true });

				const perNode = await Promise.all(nodes.map(async n => {
					const type = n.id.startsWith("gateway-") ? "gateway" : (n.id.startsWith("worker-") ? "worker" : "other");
					let connections = null;
					try {
						if (type === "gateway") connections = await ctx.call("admin.network.local", {}, { nodeID: n.id, timeout: 5000 });
						else if (type === "worker") connections = { openSockets: (await ctx.call("worker.node.processInfo", {}, { nodeID: n.id, timeout: 5000 })).openResources?.TCPSocketWrap || 0 };
					} catch (e) { /* the node does not answer */ }

					return {
						nodeId: n.id,
						type,
						hostname: n.hostname,
						services: services.filter(s => s.nodes.includes(n.id)).map(s => s.name),
						connections
					};
				}));

				const history = (await ctx.call("admin.monitor.history", { limit: 2 })).samples;
				const last = history[history.length - 1];
				const everySeconds = 60;

				const gateways = perNode.filter(n => n.type === "gateway");
				const workers = perNode.filter(n => n.type === "worker");

				return {
					status: "ok",
					traffic: last ? {
						sampledAt: last.time,
						ingressBytesPerSec: Math.round((last.bytesIn || 0) / everySeconds),
						egressBytesPerSec: Math.round((last.bytesOut || 0) / everySeconds),
						requestsPerSec: Number(((last.requests || 0) / everySeconds).toFixed(2))
					} : null,
					connections: {
						ingress: gateways.reduce((a, n) => a + (n.connections?.openSockets || 0), 0),
						intraCluster: gateways.length * workers.length + gateways.length * (gateways.length - 1) / 2 + workers.length * (workers.length - 1) / 2
					},
					topology: {
						nodes: [{ id: "internet", type: "internet" }, ...perNode.map(n => ({ id: n.nodeId, type: n.type, hostname: n.hostname, services: n.services.length }))],
						// Internet reaches the gateways, and every node talks to every other over the transporter
						links: [
							...gateways.map(g => ({ from: "internet", to: g.nodeId, via: "http" })),
							...perNode.flatMap((a, i) => perNode.slice(i + 1).map(b => ({ from: a.nodeId, to: b.nodeId, via: "transporter" })))
						]
					},
					instances: perNode
				};
			}
		},

		requests: {
			rest: {
				method: "GET",
				path: "/requests"
			},
			params: {
				limit: { type: "number", optional: true, convert: true, integer: true, min: 1, max: MAX_REQUESTS },
				status: { type: "string", optional: true, pattern: /^[1-5]xx$/ }
			},
			async handler(ctx) {
				await ctx.call("admin.verifyAdmin", { level: "platform" });

				const gateways = (await ctx.call("$node.list")).filter(n => n.available && n.id.startsWith("gateway-"));
				const all = [];

				await Promise.all(gateways.map(async n => {
					try {
						const s = await ctx.call("system.routeStats", {}, { nodeID: n.id, timeout: 5000 });
						all.push(...(s.recent || []).map(r => ({ ...r, nodeId: n.id })));
					} catch (e) { /* a gateway which does not answer adds nothing */ }
				}));

				const wanted = ctx.params.status ? Number(ctx.params.status[0]) : null;
				const requests = all
					.filter(r => !wanted || Math.floor(r.status / 100) === wanted)
					.sort((a, b) => b.time.localeCompare(a.time))
					.slice(0, ctx.params.limit || 50);

				return { requests };
			}
		}
	}
};
