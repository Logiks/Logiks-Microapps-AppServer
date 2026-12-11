"use strict";

// helpers/eventtap.js (what is recorded from an event) and admin.events (reading it back).

const { startCluster, as, errorOf } = require("./helpers/adminCluster");

describe("event log", () => {
	let cluster, tap, rows;

	beforeAll(async () => {
		cluster = await startCluster({ services: ["events"] });
		tap = require("../../api/helpers/eventtap");
		rows = [];
		global._DB.db_insertQ1 = async (db, table, row) => { rows.push({ db, table, row }); return { status: "success" }; };
	});
	afterAll(async () => cluster.stop());
	beforeEach(() => {
		process.env.ENABLE_EVENT_LOG = "true";
		delete process.env.EVENT_LOG_EXCLUDE;
		rows.length = 0;
	});
	afterEach(async () => { await tap.flush(); delete process.env.ENABLE_EVENT_LOG; });

	const parent = { requestID: "t1", action: { name: "demo.save" }, service: { name: "demo" }, meta: { user: { username: "sam" }, appInfo: { appid: "shop" } } };

	describe("what is recorded", () => {
		test("who fired the event, from where, with which data", () => {
			const row = tap.describe("node-1", "order.created", { id: 5, plugin: "orders" }, { parentCtx: parent }, "emit");

			expect(row).toMatchObject({
				event_name: "order.created", event_type: "emit", source_node: "node-1",
				source_service: "demo", source_action: "demo.save", plugin: "orders",
				user_id: "sam", appid: "shop", trace_id: "t1"
			});
			expect(JSON.parse(row.payload)).toEqual({ id: 5, plugin: "orders" });
		});

		test("secrets are hidden, and a long payload is cut", () => {
			const row = tap.describe("n", "user.login", { user: "a", password: "p1", nested: { apiKey: "k", ok: 1 } }, null, "emit");
			expect(row.payload).not.toContain("p1");
			expect(JSON.parse(row.payload)).toEqual({ user: "a", password: "***", nested: { apiKey: "***", ok: 1 } });

			process.env.EVENT_LOG_PAYLOAD_BYTES = "50";
			const long = tap.describe("n", "big", { text: "x".repeat(400) }, null, "emit");
			delete process.env.EVENT_LOG_PAYLOAD_BYTES;
			expect(long.payload.endsWith("...(cut)")).toBe(true);
			expect(long.payload_size).toBeGreaterThan(400);
		});

		test("nothing is recorded when it is switched off, for internal events, or for excluded ones", () => {
			expect(tap.describe("n", "$node.connected", {}, null, "emit")).toBeNull();
			expect(tap.describe("n", "logs.event", {}, null, "emit")).toBeNull();
			expect(tap.describe("n", "logs.audit", {}, null, "emit")).toBeNull();
			expect(tap.describe("n", "system.request_completed", {}, null, "emit")).toBeNull();
			expect(tap.describe("n", "order.created", {}, null, "emit")).not.toBeNull();

			process.env.EVENT_LOG_EXCLUDE = "order.*";
			expect(tap.describe("n", "order.created", {}, null, "emit")).toBeNull();
			expect(tap.describe("n", "logs.audit", {}, null, "emit")).not.toBeNull();

			process.env.ENABLE_EVENT_LOG = "false";
			expect(tap.describe("n", "order.created", {}, null, "emit")).toBeNull();
		});
	});

	describe("the middleware and the table", () => {
		test("an emit and a broadcast are recorded and written to log_sysevents, and still sent on", async () => {
			const sent = [];
			const { emit, broadcast } = tap.middleware;
			emit((...a) => sent.push(a))("order.created", { id: 1 }, {});
			broadcast((...a) => sent.push(a))("order.paid", { id: 1 });
			expect(sent.map(a => a[0])).toEqual(["order.created", "order.paid"]);

			await tap.flush();
			expect(rows.map(r => [r.db, r.table, r.row.event_name, r.row.event_type])).toEqual([
				["logdb", "log_sysevents", "order.created", "emit"],
				["logdb", "log_sysevents", "order.paid", "broadcast"]
			]);
		});

		test("rows from a worker are kept with their own fields only, cut to the column size", async () => {
			tap.record([{ event_name: "x".repeat(300), source_node: "worker-1", payload: "{}", evil: "drop table" }, { nothing: true }]);
			await tap.flush();

			expect(rows).toHaveLength(1);
			expect(rows[0].row.event_name).toHaveLength(200);
			expect(rows[0].row.evil).toBeUndefined();
			expect(rows[0].row.source_node).toBe("worker-1");
		});

		test("a database error does not stop the others or throw", async () => {
			const insert = global._DB.db_insertQ1;
			global._DB.db_insertQ1 = async () => { throw new Error("down"); };
			const log = jest.spyOn(console, "error").mockImplementation(() => {});
			tap.record([{ event_name: "a" }, { event_name: "b" }]);

			await expect(tap.flush()).resolves.toBeUndefined();
			log.mockRestore();
			global._DB.db_insertQ1 = insert;
		});
	});

	describe("admin.events", () => {
		let queries;
		beforeEach(() => {
			queries = [];
			global._DB.db_query = async (db, sql, values) => { queries.push({ sql, values }); return { status: "success", results: [{ event_name: "a" }] }; };
		});
		const call = (action, params, who = "platform") => cluster.gateway.call(action, params, as(who));

		test("log asks the table with the filters, newest first, and never takes values into the SQL", async () => {
			const answer = await call("admin.events.log", { name: "worker.jobs.*", plugin: "orders", user: "x'; DROP TABLE a;--", since: "2026-12-01", limit: 9999 });

			expect(answer.events).toEqual([{ event_name: "a" }]);
			expect(answer.enabled).toBe(true);
			expect(queries[0].sql).toBe("SELECT * FROM log_sysevents WHERE event_name LIKE ? AND plugin = ? AND user_id = ? AND created_on >= ? ORDER BY id DESC LIMIT 500 OFFSET 0");
			expect(queries[0].values).toEqual(["worker.jobs.%", "orders", "x'; DROP TABLE a;--", "2026-12-01"]);
		});

		test("summary and purge", async () => {
			await call("admin.events.summary", { hours: 2 });
			expect(queries[0].sql).toContain("GROUP BY event_name");

			await call("admin.events.purge", { days: 30 });
			expect(queries[1].sql).toContain("DELETE FROM log_sysevents WHERE created_on < ?");
		});

		test("platform admins only", async () => {
			expect(await errorOf(call("admin.events.log", {}, "tenant"))).toBe("FORBIDDEN_PLATFORM_ADMIN_ONLY");
			expect(await errorOf(call("admin.events.purge", { days: 1 }, "tenant"))).toBe("FORBIDDEN_PLATFORM_ADMIN_ONLY");
			expect(await errorOf(call("admin.events.purge", { days: 0 }))).toBeTruthy();
		});
	});
});
