// Entry point of the admin layer, and the one place that decides who is an admin.
//
// Two kinds of admin use the same admin.* services:
//   platform - the operator of the whole cluster (see _isPlatformAdmin in commons.js)
//   tenant   - the admin of one tenant/app (role "admin" or privilege "admin")
// A platform admin can do everything a tenant admin can.
//
// Every other admin.* service starts its actions with:
//   const level = await ctx.call("admin.verifyAdmin", { level: "platform" });
// and then limits what it returns to the caller's own tenant when level is "tenant".

"use strict";

const LEVELS = ["tenant", "platform"];

// What kind of admin is this user? Returns "platform", "tenant" or false
function adminLevel(user) {
	if (!user) return false;
	if (_isPlatformAdmin(user)) return "platform";

	const hasAdminRole = Array.isArray(user.roles) && user.roles.includes("admin");
	if (hasAdminRole || user.privilege === "admin") return "tenant";

	return false;
}

module.exports = {
	name: "admin",

	actions: {
		// Throws unless the caller is at least the asked level. Returns the caller's actual level.
		// Not exposed over HTTP (no rest block), other services call it.
		verifyAdmin: {
			params: {
				level: { type: "enum", values: LEVELS, optional: true, default: "tenant" }
			},
			handler(ctx) {
				const actual = adminLevel(ctx.meta.user);

				if (!actual || LEVELS.indexOf(actual) < LEVELS.indexOf(ctx.params.level)) {
					const code = ctx.params.level === "platform" ? "FORBIDDEN_PLATFORM_ADMIN_ONLY" : "FORBIDDEN_ADMIN_ONLY";
					throw new LogiksError("Forbidden", 403, code);
				}

				return actual;
			}
		},

		// Who am I, and which parts of the admin layer can I use? The admin UI uses this to build its menu.
		info: {
			rest: {
				method: "GET",
				path: "/"
			},
			async handler(ctx) {
				const level = await ctx.call("admin.verifyAdmin", { level: "tenant" });

				const sections = {
					apps: true,
					files: true,
					media: true,
					plugins: true,
					nodes: level === "platform",
					events: level === "platform",
					system: level === "platform"
				};

				return {
					status: "ok",
					level,
					appid: ctx.meta.appInfo?.appid,
					sections
				};
			}
		},

		// Cluster at a glance. Asks the broker, so every node of the cluster is counted, not only this one.
		overview: {
			rest: {
				method: "GET",
				path: "/overview"
			},
			async handler(ctx) {
				await ctx.call("admin.verifyAdmin", { level: "platform" });

				const nodes = await ctx.call("$node.list");
				const online = nodes.filter(n => n.available);

				const gateways = online.filter(n => n.id.startsWith("gateway-"));
				const workers = online.filter(n => n.id.startsWith("worker-"));

				return {
					status: "ok",
					timestamp: moment().format("YYYY-MM-DD HH:mm:ss"),
					nodes: {
						online: online.length,
						offline: nodes.length - online.length,
						gateways: gateways.length,
						workers: workers.length,
						other: online.length - gateways.length - workers.length
					},
					version: CONFIG.VERSION,
					environment: process.env.NODE_ENV
				};
			}
		},

		// Creates the missing RBAC policy rows for the caller's own app, from the policies the workers declared.
		// It writes data, so it is a POST.
		buildPolicy: {
			rest: {
				method: "POST",
				path: "/buildPolicy"
			},
			async handler(ctx) {
				await ctx.call("admin.verifyAdmin", { level: "tenant" });

				return await RBAC.buildPolicyTable(ctx);
			}
		}
	}
};
