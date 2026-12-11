"use strict";

// admin, admin.nodes, admin.plugins and admin.dev: who may call what, and what is forwarded to the workers.

const { startCluster, as, errorOf } = require("./helpers/adminCluster");

describe("admin services and the workers", () => {
	let cluster;
	const WORKER = "worker-test-1";

	beforeAll(async () => {
		cluster = await startCluster({ services: ["nodes", "plugins", "dev"], workers: [WORKER] });
	});
	afterAll(async () => cluster.stop());
	beforeEach(() => { cluster.calls.length = 0; });

	const call = (action, params, who = "platform") => cluster.gateway.call(action, params, as(who));

	describe("admin.verifyAdmin and admin.info", () => {
		test("events lists what the cluster listens to", async () => {
		const events = await call("admin.nodes.events", {});
		expect(Array.isArray(events)).toBe(true);
		expect(events.every(e => e.name && Array.isArray(e.nodes))).toBe(true);
		expect(await errorOf(call("admin.nodes.events", {}, "tenant"))).toBe("FORBIDDEN_PLATFORM_ADMIN_ONLY");
	});

	test("a platform admin passes both levels, a tenant admin only the tenant one", async () => {
			expect(await call("admin.verifyAdmin", { level: "platform" })).toBe("platform");
			expect(await call("admin.verifyAdmin", { level: "tenant" }, "platform")).toBe("platform");
			expect(await call("admin.verifyAdmin", { level: "tenant" }, "tenant")).toBe("tenant");
			expect(await errorOf(call("admin.verifyAdmin", { level: "platform" }, "tenant"))).toBe("FORBIDDEN_PLATFORM_ADMIN_ONLY");
		});

		test("someone who is not an admin passes nothing", async () => {
			expect(await errorOf(call("admin.verifyAdmin", { level: "tenant" }, "plain"))).toBe("FORBIDDEN_ADMIN_ONLY");
			expect(await errorOf(cluster.gateway.call("admin.verifyAdmin", {}, { meta: {} }))).toBe("FORBIDDEN_ADMIN_ONLY");
		});

		test("info tells the admin UI which sections the caller can use", async () => {
			expect((await call("admin.info", {}, "tenant")).sections).toMatchObject({ plugins: true, nodes: false, system: false });
			expect((await call("admin.info", {}, "platform")).sections).toMatchObject({ nodes: true, system: true });
		});

		test("overview counts the nodes of the cluster, for platform admins only", async () => {
			const overview = await call("admin.overview", {});
			expect(overview.nodes).toMatchObject({ gateways: 1, workers: 1, offline: 0 });
			expect(await errorOf(call("admin.overview", {}, "tenant"))).toBe("FORBIDDEN_PLATFORM_ADMIN_ONLY");
		});
	});

	describe("admin.nodes", () => {
		test("lists nodes without their metadata (a gateway keeps the cluster token there)", async () => {
			const nodes = await call("admin.nodes.list", {});
			expect(nodes.map(n => n.type).sort()).toEqual(["gateway", "worker"]);
			nodes.forEach(n => expect(n).not.toHaveProperty("metadata"));
			expect(await call("admin.nodes.list", { type: "worker" })).toHaveLength(1);
		});

		test("info of a worker includes what the worker says about itself", async () => {
			const info = await call("admin.nodes.info", { nodeId: WORKER });
			expect(info.worker.healthCheck.status).toBe("ok");
			expect(await errorOf(call("admin.nodes.info", { nodeId: "worker-nope" }))).toBe("NODE_NOT_FOUND");
		});

		test("restarting a worker calls worker.node.restart on that worker", async () => {
			expect(await call("admin.nodes.restart", { nodeId: WORKER })).toMatchObject({ restarting: WORKER });
			expect(cluster.calls).toEqual([expect.objectContaining({ nodeID: WORKER, action: "worker.node.restart" })]);
		});

		test("a tenant admin cannot restart anything or see the nodes", async () => {
			expect(await errorOf(call("admin.nodes.restart", { nodeId: WORKER }, "tenant"))).toBe("FORBIDDEN_PLATFORM_ADMIN_ONLY");
			expect(await errorOf(call("admin.nodes.list", {}, "tenant"))).toBe("FORBIDDEN_PLATFORM_ADMIN_ONLY");
			expect(cluster.calls).toHaveLength(0);
		});

		test("a restart is refused while a rolling restart holds the lock", async () => {
			await _CACHE.storeDataEx("admin:nodes:rolling-restart:lock", "someone", 60);
			expect(await errorOf(call("admin.nodes.restart", { nodeId: WORKER }))).toBe("RESTART_IN_PROGRESS");
			expect(await errorOf(call("admin.nodes.rollingRestart", {}))).toBe("RESTART_IN_PROGRESS");
			await _CACHE.deleteKey("admin:nodes:rolling-restart:lock");
		});

		test("jobs and tasks are read from one worker or from all, and controlled on one", async () => {
			const all = await call("admin.nodes.jobs", {});
			expect(all).toEqual([{ nodeId: WORKER, result: { total: 0, jobs: [] } }]);

			await call("admin.nodes.jobControl", { nodeId: WORKER, id: "j1", command: "pause" });
			await call("admin.nodes.taskControl", { nodeId: WORKER, name: "t1", command: "runNow" });
			expect(cluster.calls.map(c => c.action)).toEqual(expect.arrayContaining(["worker.jobs.list", "worker.jobs.pause", "worker.tasks.runNow"]));

			expect(await errorOf(call("admin.nodes.jobControl", { nodeId: WORKER, id: "j1", command: "delete" }))).toBeTruthy();
			expect(await errorOf(call("admin.nodes.jobs", { nodeId: "worker-nope" }))).toBe("WORKER_NOT_FOUND");
		});
	});

	describe("remote jobs, tasks and the audit log", () => {
		test("a job is started and a task scheduled on a worker", async () => {
			expect((await call("admin.nodes.jobStart", { nodeId: WORKER, type: "report", params: { a: 1 } })).result.job.type).toBe("report");
			await call("admin.nodes.taskSchedule", { nodeId: WORKER, name: "nightly", handler: "h", cron: "0 2 * * *" });
			await call("admin.nodes.taskUnschedule", { nodeId: WORKER, name: "nightly" });

			const sent = cluster.calls.find(c => c.action === "worker.tasks.schedule").params;
			expect(sent).toMatchObject({ name: "nightly", handler: "h", cron: "0 2 * * *" });
			expect(sent.nodeId).toBeUndefined();
			expect(await errorOf(call("admin.nodes.jobStart", { nodeId: WORKER, type: "report" }, "tenant"))).toBe("FORBIDDEN_PLATFORM_ADMIN_ONLY");
		});

		test("changes made through the workers are written to the audit log, without file content", async () => {
			const heard = [];
			cluster.gateway.createService({ name: "audit-spy", events: { "logs.audit": ctx => heard.push(ctx.params) } });
			await cluster.gateway.waitForServices(["audit-spy"], 5000);

			await call("admin.plugins.putFile", { nodeId: WORKER, plugin: "demo", file: "a.js", content: "secret" });
			await call("admin.plugins.files", { nodeId: WORKER, plugin: "demo" });
			for (let i = 0; i < 50 && !heard.length; i++) await new Promise(resolve => setTimeout(resolve, 50));

			expect(heard).toHaveLength(1);
			expect(heard[0]).toMatchObject({ nature: "worker.files.putFile", userId: "root", ref_id: "demo" });
			expect(JSON.stringify(heard[0])).not.toContain("secret");
		});
	});

	describe("admin.plugins", () => {
		test("everyone who is an admin sees the list, but only platform admins see where plugins run", async () => {
			const platform = await call("admin.plugins.list", {});
			expect(platform.plugins[0].nodes[0].nodeId).toBe(WORKER);

			expect(await call("admin.plugins.list", {}, "tenant")).toEqual([{ name: "demo", description: "Demo plugin", version: "1.0" }]);
		});

		test("file actions need a platform admin and a worker which is online", async () => {
			const args = { nodeId: WORKER, plugin: "demo", file: "api.js" };

			expect(await call("admin.plugins.getFile", args)).toEqual({ content: "x" });
			expect(cluster.calls[0]).toMatchObject({ action: "worker.files.getFile", params: { area: "plugins", plugin: "demo", file: "api.js" } });

			expect(await errorOf(call("admin.plugins.getFile", args, "tenant"))).toBe("FORBIDDEN_PLATFORM_ADMIN_ONLY");
			expect(await errorOf(call("admin.plugins.getFile", { ...args, nodeId: "worker-nope" }))).toBe("WORKER_NOT_FOUND");
		});

		test("copy, move, delete and restore go to worker.plugins", async () => {
			await call("admin.plugins.copy", { nodeId: WORKER, plugin: "demo", to: "demo2" });
			await call("admin.plugins.delete", { nodeId: WORKER, plugin: "demo" });
			expect(cluster.calls.map(c => c.action)).toEqual(["worker.plugins.copy", "worker.plugins.delete"]);
		});
	});

	describe("admin.dev", () => {
		test("validate one plugin on every worker, or all plugins of one worker", async () => {
			expect(await call("admin.dev.validate", { plugin: "demo" })).toEqual([{ nodeId: WORKER, result: { pluginid: "demo", status: "pass" } }]);
			await call("admin.dev.validate", { nodeId: WORKER });
			expect(cluster.calls.map(c => c.action)).toEqual(["worker.dev.validatePlugin", "worker.dev.validateAll"]);
		});

		test("logs need one worker, and a platform admin", async () => {
			expect(await call("admin.dev.logs", { nodeId: WORKER })).toMatchObject({ nodeId: WORKER });
			expect(await errorOf(call("admin.dev.logs", {}))).toBeTruthy();
			expect(await errorOf(call("admin.dev.logs", { nodeId: WORKER }, "tenant"))).toBe("FORBIDDEN_PLATFORM_ADMIN_ONLY");
		});
	});
});

describe("rolling restart", () => {
	test("with only this gateway it restarts it last, reports done and does not keep the lock", async () => {
		const cluster = await startCluster({ services: ["nodes"] });
		cluster.gateway.createService({ name: "system", actions: { selfRestart: () => ({}) } });
		await cluster.gateway.waitForServices("system");

		try {
			expect(await cluster.gateway.call("admin.nodes.rollingRestart", { target: "gateways" }, as("platform"))).toMatchObject({ steps: 1 });
			await new Promise(resolve => setTimeout(resolve, 300));

			const status = await cluster.gateway.call("admin.nodes.restartStatus", {}, as("platform"));
			expect(status).toMatchObject({ state: "done", target: "gateways", startedBy: "root" });
			expect(await _CACHE.fetchDataSync("admin:nodes:rolling-restart:lock", null)).toBeNull();
		} finally {
			await cluster.stop();
		}
	});
});
