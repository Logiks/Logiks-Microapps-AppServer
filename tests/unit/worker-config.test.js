"use strict";

// Settings of the workers: lgks_workers rows (global and per node), system.workerConfig, the revision in the
// heartbeat answer, and admin.workerconfig.

const { ServiceBroker } = require("moleculer");
const { fakeCache, LogiksError } = require("./helpers/fakes");

describe("worker settings from the AppServer", () => {
	let gateway, worker, other, table, audits;

	beforeAll(async () => {
		const cache = fakeCache();
		cache.cacheStatus = () => "ready";
		cache.listCacheKeys = async pattern => [...cache.redis.data.keys()].filter(k => k.startsWith(pattern.replace("*", "")));
		global._CACHE = cache;
		global.LogiksError = LogiksError;
		global.LOGGER = { get: () => ({ info() {}, warn() {} }) };
		global._isPlatformAdmin = () => false;
		process.env.CLUSTER_TOKEN = "secret";

		// lgks_workers as an array
		table = [];
		audits = [];
		global.MISC = { generateDefaultDBRecord: (ctx, upd) => upd ? { edited_by: "t" } : { created_by: "t", edited_by: "t" } };
		global._DB = {
			db_selectQ: async () => ({ results: table.map(r => ({ ...r })) }),
			db_insertQ1: async (db, t, row) => { table.push({ ...row }); return { status: "success" }; },
			db_updateQ: async (db, t, row, where) => { Object.assign(table.find(r => r.node_key === where.node_key), row); return { status: "success" }; }
		};
		global._WORKERS = { audit: (ctx, nature, entity, id, data) => audits.push({ nature, id, data }) };

		const make = nodeID => new ServiceBroker({ nodeID, logger: false, transporter: "Fake" });
		gateway = make("gateway-a"); worker = make("worker-w1"); other = make("worker-w2");
		gateway.createService(require("../../api/services/system.service"));
		const admin = require("../../api/services/admin/workerconfig.service");
		gateway.createService({ name: "admin", actions: { verifyAdmin: () => true } });
		gateway.createService(admin);
		await Promise.all([gateway, worker, other].map(b => b.start()));
		for (let i = 0; i < 50 && (await worker.call("$node.list", { onlyAvailable: true })).length < 3; i++) await new Promise(r => setTimeout(r, 100));
	});
	afterAll(async () => Promise.all([gateway, worker, other].map(b => b.stop())));

	const reg = (b, nodeKey) => b.call("system.registerWorker", {
		nodeID: b.nodeID, token: "secret", role: "worker", host: "h", pid: 1, pwd: "/", color: "blue",
		services: [], menus: {}, plugins: [], policies: {}, ...(nodeKey ? { nodeKey } : {})
	});
	const set = params => gateway.call("admin.workerconfig.set", params);
	const rev = async b => (await b.call("system.workerHeartbeat", { nodeID: b.nodeID, color: "blue", ts: 1 })).configRev;

	test("a worker with no settings set gets none, and every worker agrees on the revision", async () => {
		await reg(worker, "node-a"); await reg(other, "node-b");
		const got = await worker.call("system.workerConfig", { nodeID: "worker-w1" });
		expect(got).toMatchObject({ nodeKey: "node-a", values: {} });
		expect(await rev(worker)).toBe(got.rev);
		expect(await rev(other)).toBe(got.rev);
	});

	test("global settings reach every worker, the node's own win, and the revision changes", async () => {
		const before = await rev(worker);
		await set({ scope: "global", values: { ENABLE_PLUGIN_INSTALL: true, LONGJOBS_CONCURRENCY: 4 } });
		await set({ scope: "node", nodeKey: "node-b", values: { ENABLE_PLUGIN_INSTALL: false } });

		expect((await worker.call("system.workerConfig", { nodeID: "worker-w1" })).values).toEqual({ ENABLE_PLUGIN_INSTALL: true, LONGJOBS_CONCURRENCY: 4 });
		expect((await other.call("system.workerConfig", { nodeID: "worker-w2" })).values).toEqual({ ENABLE_PLUGIN_INSTALL: false, LONGJOBS_CONCURRENCY: 4 });
		expect(await rev(worker)).not.toBe(before);
		expect(table.map(r => r.node_key).sort()).toEqual(["*", "node-b"]);
		expect(audits.map(a => a.nature)).toEqual(["WORKER_CONFIG_CHANGED", "WORKER_CONFIG_CHANGED"]);
	});

	test("null takes a setting away again", async () => {
		await set({ scope: "global", values: { LONGJOBS_CONCURRENCY: null } });
		expect((await worker.call("system.workerConfig", { nodeID: "worker-w1" })).values).toEqual({ ENABLE_PLUGIN_INSTALL: true });
	});

	test("settings which are not allowed or not valid are refused and nothing is saved", async () => {
		const rows = JSON.stringify(table);
		for (const values of [{ TASKS_DIR: "/etc" }, { NODE_OPTIONS: "--x" }, { LONGJOBS_CONCURRENCY: 9999 }, { ENABLE_FILE_EDIT: "maybe" }, { PLUGIN_INSTALL_HOSTS: "a;b" }, { ENABLE_FILE_EDIT: true, TASKS_DIR: "/x" }]) {
			await expect(set({ scope: "global", values })).rejects.toMatchObject({ code: 400 });
		}
		await expect(set({ scope: "node", values: { ENABLE_FILE_EDIT: true } })).rejects.toMatchObject({ type: "NODE_KEY_REQUIRED" });
		await expect(set({ scope: "node", nodeKey: "../x", values: { ENABLE_FILE_EDIT: true } })).rejects.toMatchObject({ type: "INVALID_NODE_KEY" });
		await expect(set({ scope: "global", nodeKey: "a", values: { ENABLE_FILE_EDIT: true } })).rejects.toMatchObject({ type: "NODE_KEY_NOT_ALLOWED" });
		expect(JSON.stringify(table)).toBe(rows);
	});

	test("only a registered worker can read settings, and only its own", async () => {
		await expect(gateway.call("system.workerConfig", { nodeID: "worker-w1" })).rejects.toMatchObject({ code: 403 });
		await expect(worker.call("system.workerConfig", { nodeID: "worker-w2" })).rejects.toMatchObject({ code: 403 });
	});

	test("get lists the settings, what is saved, and whether each worker is in sync", async () => {
		const want = await rev(worker);
		await worker.call("system.workerHeartbeat", { nodeID: "worker-w1", color: "blue", ts: 2, config: { rev: want, restartRequired: ["LONGJOBS_CONCURRENCY"], rejected: { X: "no" } } });
		const got = await gateway.call("admin.workerconfig.get");

		expect(got.keys.find(k => k.key === "LONGJOBS_CONCURRENCY")).toMatchObject({ restart: true, min: 1, max: 64 });
		expect(got.keys.find(k => k.key === "TASKS_DIR")).toBeUndefined();
		expect(got.global.values).toEqual({ ENABLE_PLUGIN_INSTALL: true });
		expect(Object.keys(got.nodes)).toEqual(["node-b"]);
		const w1 = got.workers.find(w => w.nodeID === "worker-w1"), w2 = got.workers.find(w => w.nodeID === "worker-w2");
		expect(w1).toMatchObject({ nodeKey: "node-a", inSync: true, restartRequired: ["LONGJOBS_CONCURRENCY"], rejected: { X: "no" } });
		expect(w2.inSync).toBe(false);
	});

	test("schema gives every setting by name", async () => {
		const { settings } = await gateway.call("admin.workerconfig.schema");
		expect(settings.LONGJOBS_CONCURRENCY).toEqual({ type: "integer", group: "jobs", restart: true, min: 1, max: 64, description: expect.any(String) });
		expect(settings.ENABLE_FILE_EDIT).toMatchObject({ type: "boolean", restart: false });
		expect(settings.TASKS_DIR).toBeUndefined();
	});

	test("a table which cannot be read gives workers no settings instead of failing", async () => {
		const STORE = require("../../api/lib/workerconfigstore");
		global._DB.db_selectQ = async () => { throw new Error("no table"); };
		STORE.invalidate();
		expect((await STORE.effectiveFor("node-a")).values).toEqual({});
	});
});
