"use strict";

// ENV.fetchEnvInfo / _replaceCtx: session and system values come from the server, whatever the request carries

global.moment = global.moment || require("moment");
global.SESSVAR = require("../../api/helpers/sessvar");
global._CACHE = { getRedisInstance: () => ({ on: () => {}, hgetall: async () => ({}) }) };
global.USERS = { getUserData: async () => ({ userId: "alice", guid: "t1", tenantId: "t1" }) };

const ENV = require("../../api/helpers/env");
global.ENV = ENV;
require("../../api/helpers/misc");

const forged = () => ({
	META_PROCESSED: Math.floor(Date.now() / 1000),
	SESS_USER_ID: "mallory",
	SESS_PROFILE_ID: "9",
	USERID: "mallory",
	TMP_BRANCH: "X",
	data: { SESS_USER_ID: "mallory" }
});

describe("request supplied trusted values", () => {
	test("a forged META_PROCESSED does not skip rebuilding the session values", async () => {
		const info = await ENV.fetchEnvInfo({ ...forged(), sessionId: "s1" });
		expect(info.SESS_USER_ID).toBe("alice");
		expect(info.USERID).toBe("alice");
		expect(info).not.toHaveProperty("SESS_PROFILE_ID");
		expect(info).not.toHaveProperty("TMP_BRANCH");
		expect(info.data).toEqual({});
	});

	test("without a session no supplied session value survives", async () => {
		const info = await ENV.fetchEnvInfo(forged());
		expect(info).not.toHaveProperty("SESS_USER_ID");
		expect(info).not.toHaveProperty("USERID");
	});

	test("an object built by ENV is reused, a copy of it is rebuilt", async () => {
		const spy = jest.spyOn(USERS, "getUserData");
		const info = await ENV.fetchEnvInfo({ sessionId: "s1" });
		const again = await ENV.fetchEnvInfo(info);
		await ENV.fetchEnvInfo(again);
		expect(spy).toHaveBeenCalledTimes(1);
		await ENV.fetchEnvInfo({ ...info });
		expect(spy).toHaveBeenCalledTimes(2);
		spy.mockRestore();
	});

	test("_replaceCtx ignores them in params and meta", async () => {
		const out = await _replaceCtx("#SESS_USER_ID#|#SESS_PROFILE_ID#|#TMP_BRANCH#|#name#", {
			params: { ...forged(), name: "ok" },
			meta: forged()
		});
		expect(out).toBe("|||ok");
	});
});

describe("session values", () => {
	const record = (extra) => jest.spyOn(USERS, "getUserData").mockResolvedValueOnce({ userId: "alice", ...extra });

	test("privilege id and login time come from the session record", async () => {
		record({ privilege: "user", privilege_details: { id: 7, name: "user" }, timestamp: "2026-01-02 03:04:05" });
		const info = await ENV.fetchEnvInfo({ sessionId: "s1" });
		expect(info.SESS_PRIVILEGE_ID).toBe(7);
		expect(info.SESS_PRIVILEGE_NAME).toBe("user");
		expect(info.SESS_LOGIN_TIME).toBe("2026-01-02 03:04:05");
		expect(info.SESS_DATE_YESTERDAY).toMatch(/^\d{4}-\d{2}-\d{2}$/);
	});

	test("a missing privilege id is never blank", async () => {
		record({});
		expect((await ENV.fetchEnvInfo({ sessionId: "s1" })).SESS_PRIVILEGE_ID).toBe(999999);
		expect((await ENV.fetchEnvInfo({})).SESS_PRIVILEGE_ID).toBe(999999);
	});

	test("a caller without a login session gets its verified identity", async () => {
		const info = await ENV.fetchEnvInfo({ user: { guid: "t1", userId: "key1", privilege: "api", roles: ["service"] } });
		expect(info).toMatchObject({ SESS_GUID: "t1", SESS_TENANT_ID: "t1", SESS_USER_ID: "key1", SESS_PRIVILEGE_NAME: "api", SESS_ROLE_LIST: ["service"] });
	});

	test("zero and false are substituted, not blanked", () => {
		expect(_replace("#a#|#b#|#c#|%a%", { a: 0, b: false })).toBe("0|false||0");
	});

	test("list values are escaped in RAW clauses", () => {
		const QUERY = require("../../api/helpers/query");
		const out = QUERY.updateWhereFromEnv({ "FIND_IN_SET(r, '#SESS_ROLE_LIST#')": "RAW" }, { SESS_ROLE_LIST: ["a'b", "c"] });
		expect(Object.keys(out)).toEqual(["FIND_IN_SET(r, 'a''b,c')"]);
	});
});

describe("user scopes", () => {
	test("are keyed by scope id, matched on the users column, and survive being stored as JSON", async () => {
		let where;
		global._DB = { db_selectQ: async (db, table, cols, w) => { where = w; return { results: [{ scopeid: "orders", scopes: '["read"]' }, { scopeid: "bad", scopes: "{" }] }; } };
		const USERS_CTRL = require("../../api/controllers/users");
		const scopes = await USERS_CTRL.getUserScopes("t1", "alice");
		expect(where).toMatchObject({ users: "alice", guid: [["global", "t1"], "IN"] });
		expect(JSON.parse(JSON.stringify(scopes))).toEqual({ orders: ["read"] });
	});
});
