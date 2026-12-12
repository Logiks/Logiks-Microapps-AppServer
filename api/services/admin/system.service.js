// What this gateway runs on and with: runtime, OS, build, environment, disk, installed packages, database size.
// Platform admins only. It describes the gateway which answers. For a worker see admin.nodes.info.
//
//   info       runtime and OS, build (version, git commit), environment variables, disk
//   packages   the packages of package.json with the installed version and license
//   database   size and table count of the databases
//
// Secrets are never shown. The value of an environment variable whose name looks like a secret is hidden, and
// so are the user and password of a URL (mysql://user:pass@host becomes mysql://***@host). There is no
// option to reveal them.

"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFile } = require("child_process");

const SECRET_NAME = /secret|password|passwd|pass$|token|key|salt|credential|private|dsn|cookie|session|auth/i;
const ROOT = process.cwd();

// Value which is safe to show
function safeValue(name, value) {
	if (SECRET_NAME.test(name)) return value === "" ? "" : "********";
	// user:password@ of a URL
	return String(value).replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/gi, "$1***@");
}

let BUILD = null;
function git(args) {
	return new Promise(resolve => {
		execFile("git", args, { cwd: ROOT, timeout: 3000 }, (err, out) => resolve(err ? null : out.trim()));
	});
}

async function build() {
	if (BUILD) return BUILD;

	const pkg = readJson(path.join(ROOT, "package.json")) || {};
	BUILD = {
		name: pkg.name,
		version: pkg.version,
		commit: await git(["rev-parse", "--short", "HEAD"]),
		branch: await git(["rev-parse", "--abbrev-ref", "HEAD"]),
		committedAt: await git(["log", "-1", "--format=%cI"])
	};
	return BUILD;
}

function readJson(file) {
	try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch (e) { return null; }
}

function disk() {
	try {
		const s = fs.statfsSync(ROOT);
		const total = s.blocks * s.bsize, free = s.bavail * s.bsize;
		return { path: ROOT, total, used: total - free, available: free, usedPercent: total ? Number(((total - free) / total * 100).toFixed(1)) : null };
	} catch (e) {
		return { error: e.message };
	}
}

module.exports = {
	name: "admin.system",

	actions: {
		info: {
			rest: {
				method: "GET",
				path: "/"
			},
			async handler(ctx) {
				await ctx.call("admin.verifyAdmin", { level: "platform" });

				const env = Object.fromEntries(Object.keys(process.env).sort().map(k => [k, safeValue(k, process.env[k])]));
				const cpus = os.cpus();

				return {
					status: "ok",
					node: this.broker.nodeID,
					environment: process.env.NODE_ENV,
					build: await build(),
					runtime: {
						node: process.version,
						v8: process.versions.v8,
						npm: (process.env.npm_config_user_agent || "").match(/npm\/(\S+)/)?.[1] || null,
						pid: process.pid,
						uptime: Math.round(process.uptime()),
						timezone: Intl.DateTimeFormat().resolvedOptions().timeZone
					},
					os: {
						type: os.type(),
						platform: os.platform(),
						release: os.release(),
						version: os.version(),
						arch: os.arch(),
						hostname: os.hostname(),
						cpuModel: cpus[0]?.model,
						cores: cpus.length,
						uptime: Math.round(os.uptime()),
						loadAverage: os.loadavg(),
						totalMemory: os.totalmem(),
						freeMemory: os.freemem()
					},
					disk: disk(),
					env
				};
			}
		},

		packages: {
			rest: {
				method: "GET",
				path: "/packages"
			},
			async handler(ctx) {
				await ctx.call("admin.verifyAdmin", { level: "platform" });

				const pkg = readJson(path.join(ROOT, "package.json")) || {};
				const list = [];

				for (const [type, deps] of [["dep", pkg.dependencies], ["dev", pkg.devDependencies]]) {
					for (const [name, wanted] of Object.entries(deps || {})) {
						const installed = readJson(path.join(ROOT, "node_modules", name, "package.json"));
						const license = installed?.license;
						list.push({
							name,
							type,
							wanted,
							version: installed?.version || null,
							license: typeof license === "object" ? license?.type : license || null
						});
					}
				}

				return { total: list.length, packages: list.sort((a, b) => a.name.localeCompare(b.name)) };
			}
		},

		database: {
			rest: {
				method: "GET",
				path: "/database"
			},
			async handler(ctx) {
				await ctx.call("admin.verifyAdmin", { level: "platform" });

				const databases = {};
				for (const key of ["appdb", "logdb"]) {
					try {
						const r = await _DB.db_query(key,
							"SELECT DATABASE() AS name, COUNT(*) AS tables, COALESCE(SUM(data_length), 0) AS dataBytes, COALESCE(SUM(index_length), 0) AS indexBytes " +
							"FROM information_schema.tables WHERE table_schema = DATABASE()", []);
						if (!r || r.status === "error") throw new Error("query failed");

						const row = r.results?.[0] || {};
						databases[key] = {
							ok: true,
							name: row.name,
							tables: Number(row.tables),
							dataBytes: Number(row.dataBytes),
							indexBytes: Number(row.indexBytes),
							sizeBytes: Number(row.dataBytes) + Number(row.indexBytes)
						};
					} catch (err) {
						databases[key] = { ok: false, error: err.message };
					}
				}

				return { databases };
			}
		}
	}
};
