// Who is logged in. A session is a refresh token which is still valid (kept in Redis by the auth service).
//
//   list     the sessions, newest first. A tenant admin sees the sessions of their own tenant,
//            a platform admin sees all, and can filter by tenantId.
//   revoke   ends one session. Its access token stops working at once, because the session record is gone.
//
// Ending all sessions of a user is what auth.logoutAll does for the user themselves.

"use strict";

const MAX_LIMIT = 500;

async function scan(redis, pattern, max) {
	const keys = [];
	let cursor = "0";
	do {
		const [next, found] = await redis.scan(cursor, "MATCH", pattern, "COUNT", 500);
		cursor = next;
		keys.push(...found);
	} while (cursor !== "0" && keys.length < max);
	return keys;
}

module.exports = {
	name: "admin.sessions",

	actions: {
		list: {
			rest: {
				method: "GET",
				path: "/"
			},
			params: {
				tenantId: { type: "string", optional: true },
				userId: { type: "string", optional: true },
				limit: { type: "number", optional: true, convert: true, integer: true, min: 1, max: MAX_LIMIT }
			},
			async handler(ctx) {
				const level = await ctx.call("admin.verifyAdmin", { level: "tenant" });
				if (_CACHE.cacheStatus() !== "ready") throw new LogiksError("Sessions are kept in Redis, which is not available", 503, "CACHE_DOWN");

				const redis = _CACHE.getRedisInstance();
				const tenantId = level === "tenant" ? String(ctx.meta.user.tenantId) : ctx.params.tenantId;

				const keys = await scan(redis, "refresh:ref:*", 20000);
				const sessions = [];

				for (const key of keys) {
					const raw = await redis.get(key);
					if (!raw) continue;

					let s;
					try { s = JSON.parse(raw); } catch (e) { continue; }

					if (tenantId && String(s.tenantId) !== String(tenantId)) continue;
					if (ctx.params.userId && String(s.userId) !== String(ctx.params.userId)) continue;

					sessions.push({
						sessionId: s.sessionId,
						tenantId: s.tenantId,
						userId: s.userId,
						deviceType: s.deviceType,
						ip: s.ip,
						startedAt: new Date(Number(String(s.sessionId).split(":")[1]) || 0).toISOString(),
						expiresInSeconds: await redis.ttl(key)
					});
				}

				sessions.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
				const limit = ctx.params.limit || 100;

				return { total: sessions.length, sessions: sessions.slice(0, limit) };
			}
		},

		revoke: {
			rest: {
				method: "POST",
				path: "/revoke"
			},
			params: { sessionId: "string" },
			async handler(ctx) {
				const level = await ctx.call("admin.verifyAdmin", { level: "tenant" });
				if (_CACHE.cacheStatus() !== "ready") throw new LogiksError("Sessions are kept in Redis, which is not available", 503, "CACHE_DOWN");

				const redis = _CACHE.getRedisInstance();
				const sessionId = ctx.params.sessionId;
				const raw = await redis.get(`refresh:ref:${sessionId}`);
				if (!raw) throw new LogiksError("Session not found, or already ended", 404, "SESSION_NOT_FOUND");

				const s = JSON.parse(raw);
				// A tenant admin ends sessions of their own tenant only. Same answer as a missing session, so ids do not leak.
				if (level === "tenant" && String(s.tenantId) !== String(ctx.meta.user.tenantId)) {
					throw new LogiksError("Session not found, or already ended", 404, "SESSION_NOT_FOUND");
				}

				await redis.del(`refresh:ref:${sessionId}`);
				await redis.del(`user:${sessionId}`);
				await redis.srem(`user_sessions:${s.tenantId}:${s.userId}`, `ref:${sessionId}`);
				if (typeof SESSVAR !== "undefined") await SESSVAR.destroy(sessionId);

				_WORKERS.audit(ctx, "ADMIN_SESSION_REVOKED", "sessions", sessionId, { tenantId: s.tenantId, userId: s.userId });
				return { status: "success", sessionId };
			}
		}
	}
};
