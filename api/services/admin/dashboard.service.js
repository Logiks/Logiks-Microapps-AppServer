// Everything the admin dashboard shows, in one call. Platform admins only.
//
// Each part is read on its own, and one which fails (a worker which does not answer, a database which is
// down) leaves that part null and says so under problems, instead of failing the whole dashboard.
//
// Change against an hour ago (cpu, ram) is the difference of the cluster average now and in the oldest sample
// of the last hour, in percentage points.

"use strict";

const HOUR_SAMPLES = 61;

const avg = list => list.length ? Number((list.reduce((a, b) => a + b, 0) / list.length).toFixed(1)) : null;

module.exports = {
	name: "admin.dashboard",

	actions: {
		get: {
			rest: {
				method: "GET",
				path: "/"
			},
			async handler(ctx) {
				await ctx.call("admin.verifyAdmin", { level: "platform" });

				const problems = [];
				const part = async (name, fn) => {
					try { return await fn(); } catch (err) { problems.push({ part: name, message: err.message }); return null; }
				};

				const stats = await part("stats", () => ctx.call("admin.monitor.collect"));
				const history = await part("history", () => ctx.call("admin.monitor.history", { limit: 1440 }));
				const system = await part("system", () => ctx.call("admin.system.info"));
				const database = await part("database", () => ctx.call("admin.system.database"));
				const health = await part("health", () => ctx.call("admin.health"));
				const errors = await part("errors", () => ctx.call("admin.logs.errors", { limit: 5 }));
				const pm2 = await part("pm2", () => ctx.call("admin.pm2.list"));
				const plugins = await part("plugins", () => ctx.call("admin.plugins.list"));
				const failedJobs = await part("jobs", async () => {
					let total = 0;
					for (const id of await _WORKERS.workerIds(ctx)) {
						try { total += (await ctx.call("worker.jobs.list", { status: "failed", limit: 1 }, { nodeID: id, timeout: 5000 })).total || 0; } catch (e) { /* the worker does not answer */ }
					}
					return total;
				});

				const ok = (stats?.nodes || []).filter(n => !n.error);
				const cpu = avg(ok.map(n => n.cpu.utilization).filter(v => v != null));
				const ram = avg(ok.map(n => n.ram.usedPercent).filter(v => v != null));

				// The first sample of the last hour, to say how much it has changed
				const hour = (history?.samples || []).slice(-HOUR_SAMPLES);
				const before = hour.length > 1 ? hour[0] : null;
				const sampleAvg = (s, key) => avg((s?.nodes || []).map(n => n[key]).filter(v => v != null));
				const change = (now, key) => before && now != null && sampleAvg(before, key) != null ? Number((now - sampleAvg(before, key)).toFixed(1)) : null;

				// Share of the last 24 hours in which every node answered
				const samples = history?.samples || [];
				const healthyPercent = samples.length ? Number((samples.filter(s => s.unreachable === 0).length / samples.length * 100).toFixed(2)) : null;

				return {
					status: health?.status || "unknown",
					timestamp: moment().format("YYYY-MM-DD HH:mm:ss"),
					cpu: { percent: cpu, change: change(cpu, "cpu") },
					ram: { percent: ram, change: change(ram, "ram") },
					disk: system?.disk ? { percent: system.disk.usedPercent, total: system.disk.total, used: system.disk.used } : null,
					processes: pm2?.totals?.processes ?? stats?.cluster?.nodes ?? null,
					modules: plugins?.plugins?.length ?? null,
					failedJobs,
					database: database ? {
						ok: Object.values(database.databases).every(d => d.ok),
						sizeBytes: Object.values(database.databases).reduce((a, d) => a + (d.sizeBytes || 0), 0),
						databases: database.databases
					} : null,
					uptime: { seconds: system?.runtime?.uptime ?? null, healthyPercent, sinceSamples: samples.length },
					deployment: { version: CONFIG.VERSION || system?.build?.version || null, commit: system?.build?.commit || null },
					cluster: stats?.cluster || null,
					recentErrors: errors?.errors || [],
					problems
				};
			}
		}
	}
};
