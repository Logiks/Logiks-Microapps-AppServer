// Applications of this AppServer: the folders under misc/apps/ and their entries in applications.json.
//
//   list, info     tenant admins see their own app, platform admins see all apps
//   create, register, unregister, delete, deleted, restore     platform admins only
//
// A deleted app is not erased, its folder is moved to temp/apps/ and can be restored.
// Creating or deleting a folder does not touch applications.json. register and unregister do that, and
// they are used at once, without a restart. domains, addDomain, updateDomain and removeDomain manage the domains table
// (which host name opens which app), which all gateways share.
// An app which is still in applications.json cannot be deleted.
//
// Each gateway has its own misc/ folder, so send nodeId to work on a particular gateway.
// Creating and changing needs ENABLE_FILE_EDIT=true in the .env of the gateway.
// The files inside an app are managed by admin.files (area "apps").

"use strict";

const fs = require("fs");
const path = require("path");

const APP_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const DOMAIN_NAME = /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?(:\d{1,5})?$/;
const MAX_ENTRY_BYTES = 50 * 1024;
const APP_FOLDERS = ["components", "i18n", "layouts", "menus", "pages"];

const NODE = { nodeId: { type: "string", optional: true } };

module.exports = {
	name: "admin.apps",

	actions: {
		// Platform admin: all apps, from the folders and from applications.json. Tenant admin: their own app.
		list: {
			rest: {
				method: "GET",
				path: "/"
			},
			params: NODE,
			async handler(ctx) {
				const level = await ctx.call("admin.verifyAdmin", { level: "tenant" });

				return await _WORKERS.onGateway(ctx, () => {
					const registered = BASEAPP.listApplications();
					const own = ctx.meta.appInfo?.appid;

					const appids = new Set([...appFolders(), ...registered.map(a => a.appid)]);

					return [...appids]
						.filter(appid => level === "platform" || appid === own)
						.sort()
						.map(appid => summarise(appid, registered.find(a => a.appid === appid)));
				});
			}
		},

		info: {
			rest: {
				method: "GET",
				path: "/info"
			},
			params: { ...NODE, appid: "string" },
			async handler(ctx) {
				const level = await ctx.call("admin.verifyAdmin", { level: "tenant" });

				return await _WORKERS.onGateway(ctx, () => {
					const appid = ctx.params.appid;

					if (level === "tenant" && appid !== ctx.meta.appInfo?.appid) {
						throw new LogiksError("Not allowed for this app", 403, "FORBIDDEN_APP");
					}

					const entry = BASEAPP.listApplications().find(a => a.appid === appid);
					const folder = appPath(appid);
					if (!entry && !fs.existsSync(folder)) throw new LogiksError("App not found", 404, "APP_NOT_FOUND", { appid });

					const result = {
						...summarise(appid, entry),
						folders: fs.existsSync(folder) ? countFiles(folder) : null
					};

					// The whole applications.json entry is for platform admins only
					if (level === "platform") result.entry = entry || null;

					return result;
				});
			}
		},

		// A new app folder with the usual sub folders, or a copy of another app when copyFrom is given
		create: {
			rest: {
				method: "POST",
				path: "/create"
			},
			params: { ...NODE, appid: "string", copyFrom: { type: "string", optional: true } },
			async handler(ctx) {
				await ctx.call("admin.verifyAdmin", { level: "platform" });

				return await _WORKERS.onGateway(ctx, () => {
					assertEditable();

					const target = newAppPath(ctx.params.appid);

					if (ctx.params.copyFrom) {
						fs.cpSync(existingAppPath(ctx.params.copyFrom), target, { recursive: true });
					} else {
						APP_FOLDERS.forEach(name => fs.mkdirSync(path.join(target, name), { recursive: true }));
					}

					return changed(ctx, "CREATED", ctx.params.appid);
				});
			}
		},

		// Adds or changes the entry of an app in applications.json (the folder must exist)
		register: {
			rest: {
				method: "POST",
				path: "/register"
			},
			params: { ...NODE, appid: "string", entry: "object" },
			async handler(ctx) {
				await ctx.call("admin.verifyAdmin", { level: "platform" });

				return await _WORKERS.onGateway(ctx, () => {
					assertEditable();
					existingAppPath(ctx.params.appid);

					const entry = checkEntry(ctx.params.entry);
					BASEAPP.saveApplication({ ...entry, appid: ctx.params.appid });

					return changed(ctx, "REGISTERED", ctx.params.appid);
				});
			}
		},

		// Takes an app out of applications.json, its folder stays
		unregister: {
			rest: {
				method: "POST",
				path: "/unregister"
			},
			params: { ...NODE, appid: "string" },
			async handler(ctx) {
				await ctx.call("admin.verifyAdmin", { level: "platform" });

				return await _WORKERS.onGateway(ctx, () => {
					assertEditable();

					if (!BASEAPP.removeApplication(ctx.params.appid)) {
						throw new LogiksError("App is not in applications.json", 404, "APP_NOT_REGISTERED");
					}

					return changed(ctx, "UNREGISTERED", ctx.params.appid);
				});
			}
		},

		// Domains (lgks_domains) say which app a host name opens. The table is shared by all gateways.
		// Tenant admins can see the domains of their own app, only platform admins add or remove them.
		domains: {
			rest: {
				method: "GET",
				path: "/domains"
			},
			params: { appid: { type: "string", optional: true } },
			async handler(ctx) {
				const level = await ctx.call("admin.verifyAdmin", { level: "tenant" });

				// A tenant admin sees the domains of their own app, and cannot change them
				const appid = level === "tenant" ? ctx.meta.appInfo?.appid : ctx.params.appid;
				const where = appid ? { appid } : {};
				const found = await _DB.db_selectQ("appdb", "lgks_domains", "domain_host, appid, mode, blocked", where, {}, "ORDER BY appid, domain_host");

				return { domains: found?.results || [] };
			}
		},

		addDomain: {
			rest: {
				method: "POST",
				path: "/domains/add"
			},
			params: { host: "string", appid: "string", blocked: { type: "boolean", optional: true } },
			async handler(ctx) {
				await ctx.call("admin.verifyAdmin", { level: "platform" });

				const host = ctx.params.host.trim().toLowerCase();
				if (!DOMAIN_NAME.test(host)) throw new LogiksError("Invalid domain name", 400, "INVALID_DOMAIN", { host });
				if (!APP_NAME.test(ctx.params.appid)) throw new LogiksError("Invalid app name", 400, "INVALID_APP");

				const known = await _DB.db_selectQ("appdb", "lgks_domains", "domain_host", { domain_host: host }, {});
				if (known?.results?.length) throw new LogiksError("This domain already exists", 409, "DOMAIN_EXISTS", { host });

				const saved = await _DB.db_insertQ1("appdb", "lgks_domains", {
					domain_host: host,
					appid: ctx.params.appid,
					mode: "-",
					blocked: ctx.params.blocked ? "true" : "false",
					...MISC.generateDefaultDBRecord(ctx, false)
				});
				if (!saved || saved.status === "error") throw new LogiksError("Domain could not be saved", 500, "DOMAIN_NOT_SAVED");

				return domainsChanged(ctx, "ADDED", host);
			}
		},

		// Points a domain at another app, or blocks / unblocks it
		updateDomain: {
			rest: {
				method: "POST",
				path: "/domains/update"
			},
			params: {
				host: "string",
				appid: { type: "string", optional: true },
				blocked: { type: "boolean", optional: true }
			},
			async handler(ctx) {
				await ctx.call("admin.verifyAdmin", { level: "platform" });

				const host = ctx.params.host.trim().toLowerCase();
				const changes = {};
				if (ctx.params.appid !== undefined) {
					if (!APP_NAME.test(ctx.params.appid)) throw new LogiksError("Invalid app name", 400, "INVALID_APP");
					changes.appid = ctx.params.appid;
				}
				if (ctx.params.blocked !== undefined) changes.blocked = ctx.params.blocked ? "true" : "false";
				if (!Object.keys(changes).length) throw new LogiksError("Nothing to update", 400, "NOTHING_TO_UPDATE");

				const known = await _DB.db_selectQ("appdb", "lgks_domains", "domain_host", { domain_host: host }, {});
				if (!known?.results?.length) throw new LogiksError("Domain not found", 404, "DOMAIN_NOT_FOUND", { host });

				const saved = await _DB.db_updateQ("appdb", "lgks_domains", { ...changes, ...MISC.generateDefaultDBRecord(ctx, true) }, { domain_host: host });
				if (!saved || saved.status === "error") throw new LogiksError("Domain could not be updated", 500, "DOMAIN_NOT_UPDATED");

				return domainsChanged(ctx, "UPDATED", host);
			}
		},

		removeDomain: {
			rest: {
				method: "POST",
				path: "/domains/remove"
			},
			params: { host: "string" },
			async handler(ctx) {
				await ctx.call("admin.verifyAdmin", { level: "platform" });

				const host = ctx.params.host.trim().toLowerCase();
				const removed = await _DB.db_deleteQ("appdb", "lgks_domains", { domain_host: host });
				if (!removed || removed.status === "error") throw new LogiksError("Domain could not be removed", 500, "DOMAIN_NOT_REMOVED");

				return domainsChanged(ctx, "REMOVED", host);
			}
		},

		// Moves the app folder out of misc/apps, so it can be restored
		delete: {
			rest: {
				method: "POST",
				path: "/delete"
			},
			params: { ...NODE, appid: "string" },
			async handler(ctx) {
				await ctx.call("admin.verifyAdmin", { level: "platform" });

				return await _WORKERS.onGateway(ctx, async () => {
					assertEditable();

					const source = existingAppPath(ctx.params.appid);

					if (await BASEAPP.getAppInfo(ctx.params.appid)) {
						throw new LogiksError("The app is still in applications.json, remove it there first", 409, "APP_IN_USE");
					}

					const deleted = `${ctx.params.appid}-${Date.now()}`;
					fs.mkdirSync(trashPath(), { recursive: true });
					fs.renameSync(source, path.join(trashPath(), deleted));

					return { ...changed(ctx, "DELETED", ctx.params.appid), deleted };
				});
			}
		},

		deleted: {
			rest: {
				method: "GET",
				path: "/deleted"
			},
			params: NODE,
			async handler(ctx) {
				await ctx.call("admin.verifyAdmin", { level: "platform" });

				return await _WORKERS.onGateway(ctx, () => {
					if (!fs.existsSync(trashPath())) return { apps: [] };

					const apps = fs.readdirSync(trashPath(), { withFileTypes: true })
						.filter(e => e.isDirectory())
						.map(e => ({
							deleted: e.name,
							appid: e.name.replace(/-\d+$/, ""),
							date: new Date(Number(e.name.match(/-(\d+)$/)?.[1])).toISOString()
						}));

					return { apps };
				});
			}
		},

		// Brings a deleted app back, under its old name or a new one
		restore: {
			rest: {
				method: "POST",
				path: "/restore"
			},
			params: { ...NODE, deleted: "string", to: { type: "string", optional: true } },
			async handler(ctx) {
				await ctx.call("admin.verifyAdmin", { level: "platform" });

				return await _WORKERS.onGateway(ctx, () => {
					assertEditable();

					const source = path.join(trashPath(), path.basename(ctx.params.deleted));
					if (!fs.existsSync(source)) throw new LogiksError("Deleted app not found", 404, "DELETED_APP_NOT_FOUND");

					const appid = ctx.params.to || ctx.params.deleted.replace(/-\d+$/, "");
					fs.renameSync(source, newAppPath(appid));

					return changed(ctx, "RESTORED", appid);
				});
			}
		}
	}
};

// ---------------------------------------------------------------------------

function appsPath() {
	return path.join(CONFIG.ROOT_PATH, "misc", "apps");
}

// Folders of misc/apps, leaving out hidden ones and the ones switched off with a z_, x_ or temp_ prefix
function appFolders() {
	if (!fs.existsSync(appsPath())) return [];

	return fs.readdirSync(appsPath(), { withFileTypes: true })
		.filter(e => e.isDirectory() && !e.name.startsWith(".") && !["z", "x", "temp"].includes(e.name.split("_")[0]))
		.map(e => e.name);
}

function trashPath() {
	return path.join(CONFIG.ROOT_PATH, "temp", "apps");
}

function appPath(appid) {
	if (typeof appid !== "string" || !APP_NAME.test(appid)) {
		throw new LogiksError("Invalid app name", 400, "INVALID_APP", { appid });
	}
	return path.join(appsPath(), appid);
}

function existingAppPath(appid) {
	const folder = appPath(appid);
	if (!fs.existsSync(folder) || !fs.statSync(folder).isDirectory()) {
		throw new LogiksError("App not found", 404, "APP_NOT_FOUND", { appid });
	}
	return folder;
}

function newAppPath(appid) {
	const folder = appPath(appid);
	if (fs.existsSync(folder)) throw new LogiksError("An app with this name already exists", 409, "APP_EXISTS", { appid });
	return folder;
}

function assertEditable() {
	if (process.env.ENABLE_FILE_EDIT !== "true") {
		throw new LogiksError("File editing is disabled on this server", 403, "FILE_EDIT_DISABLED");
	}
}

// What a tenant admin may know about an app
function summarise(appid, entry) {
	return {
		appid,
		hasFolder: fs.existsSync(path.join(appsPath(), appid)),
		registered: !!entry,
		name: entry?.name,
		env: entry?.env,
		version: entry?.vers,
		theme: entry?.theme,
		access: entry?.access
	};
}

// Number of files in each sub folder of an app
function countFiles(folder) {
	const count = dir => fs.readdirSync(dir, { withFileTypes: true })
		.reduce((total, e) => total + (e.isDirectory() ? count(path.join(dir, e.name)) : 1), 0);

	return Object.fromEntries(
		fs.readdirSync(folder, { withFileTypes: true })
			.filter(e => e.isDirectory() && !e.name.startsWith("."))
			.map(e => [e.name, count(path.join(folder, e.name))])
	);
}

// An applications.json entry: an object of moderate size, with text in the fields every app has
function checkEntry(entry) {
	const bad = reason => new LogiksError(`Invalid app entry: ${reason}`, 400, "INVALID_APP_ENTRY");

	if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw bad("it must be an object");
	if (JSON.stringify(entry).length > MAX_ENTRY_BYTES) throw bad("it is too large");
	for (const field of ["name", "env", "theme", "access"]) {
		if (entry[field] !== undefined && typeof entry[field] !== "string") throw bad(`${field} must be text`);
	}
	if (entry.vers !== undefined && typeof entry.vers !== "number") throw bad("vers must be a number");

	return entry;
}

function domainsChanged(ctx, what, host) {
	_WORKERS.audit(ctx, `ADMIN_DOMAIN_${what}`, "domains", host);
	ctx.broker.broadcast("admin.domains.changed", { host });

	return { status: "success", host };
}

function changed(ctx, what, appid) {
	_WORKERS.audit(ctx, `ADMIN_APP_${what}`, "apps", appid);

	// The gateways forget the pages and menus they cached for this app
	ctx.broker.broadcast("admin.files.changed", { area: "apps", app: appid });

	return { status: "success", appid };
}
