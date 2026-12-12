// Installing plugins on the workers, and moving them between workers. Platform admins only.
//
//   install    from a git repository (source "repo"), a zip or tar.gz at a URL (source "url"), or an uploaded
//              file (source "zip", after sending it with chunk). Can install on several workers at once (nodeIds).
//   chunk      one part of an upload. The API accepts 1 MB bodies, so a file is sent in parts of 512 KB at most
//   records    where each installed plugin came from, and the backup of what it replaced
//   rollback   puts back the version which the last install or update of a plugin replaced
//   transfer   copies a plugin to other workers, or moves it (the original goes to the deleted plugins of its
//              worker). With source "trash" a deleted plugin of one worker is restored on other workers.
//
// What an install does on the worker (checks, backup, requirements from logiks.json, database changes,
// rollback if it fails) is described in the worker's lib/plugininstall.js.
// The worker must run with ENABLE_PLUGIN_INSTALL=true and ENABLE_FILE_EDIT=true.

"use strict";

const UPLOAD_TTL = 3600;
const MAX_CHUNK_BASE64 = 900 * 1024;
const MAX_CHUNKS = 120;                                             // 120 x 512 KB, a little over the 50 MB limit
const UPLOAD_ID = /^[A-Za-z0-9-]{8,64}$/;
const LOCAL_UPLOADS = new Map();

const redisReady = () => _CACHE.cacheStatus() === "ready";
// An upload belongs to the admin who started it
const ownerOf = ctx => String(ctx.meta.user?.id ?? ctx.meta.user?.userId ?? ctx.meta.user?.username ?? "unknown");
const chunkKey = (ctx, uploadId, index) => `admin:upload:${ownerOf(ctx)}:${uploadId}:${index}`;

async function putChunk(key, data) {
	if (redisReady()) await _CACHE.getRedisInstance().set(key, data, "EX", UPLOAD_TTL);
	else LOCAL_UPLOADS.set(key, data);
}

async function takeChunk(key) {
	if (redisReady()) return await _CACHE.getRedisInstance().get(key);
	return LOCAL_UPLOADS.get(key) || null;
}

async function dropChunk(key) {
	if (redisReady()) await _CACHE.getRedisInstance().del(key);
	else LOCAL_UPLOADS.delete(key);
}

// The workers which are online, and a check that the ones asked for are among them
async function workers(ctx, ids) {
	const online = await _WORKERS.workerIds(ctx);
	for (const id of ids) {
		if (!online.includes(id)) throw new LogiksError("Worker not found or offline", 404, "WORKER_NOT_FOUND", { nodeId: id });
	}
	return ids;
}

// Several workers: each answers for itself, one failing does not stop the others
async function onEach(ctx, ids, fn) {
	const results = [];
	for (const nodeId of ids) {
		try {
			results.push({ nodeId, result: await fn(nodeId) });
		} catch (err) {
			results.push({ nodeId, error: err.message, type: err.type });
		}
	}
	return results;
}

function targetIds(params) {
	const ids = params.nodeIds && params.nodeIds.length ? params.nodeIds : (params.nodeId ? [params.nodeId] : []);
	if (!ids.length) throw new LogiksError("Name the worker in nodeId, or several in nodeIds", 400, "NODE_REQUIRED");
	return [...new Set(ids)];
}

// The chunks of an upload put together
async function assemble(ctx, uploadId) {
	const first = await takeChunk(chunkKey(ctx, uploadId, "meta"));
	if (!first) throw new LogiksError("Upload not found or expired", 404, "UPLOAD_NOT_FOUND");

	const meta = JSON.parse(first);
	const parts = [];
	for (let i = 0; i < meta.total; i++) {
		const part = await takeChunk(chunkKey(ctx, uploadId, i));
		if (part === null) throw new LogiksError(`Part ${i + 1} of ${meta.total} is missing`, 400, "UPLOAD_INCOMPLETE", { missing: i });
		parts.push(part);
	}

	return { meta, content: parts.join("") };
}

async function dropUpload(ctx, uploadId, total) {
	await dropChunk(chunkKey(ctx, uploadId, "meta"));
	for (let i = 0; i < total; i++) await dropChunk(chunkKey(ctx, uploadId, i));
}

module.exports = {
	name: "admin.plugins.install",

	actions: {
		chunk: {
			rest: {
				method: "POST",
				path: "/chunk"
			},
			params: {
				uploadId: { type: "string", pattern: UPLOAD_ID },
				index: { type: "number", integer: true, min: 0, max: MAX_CHUNKS - 1 },
				total: { type: "number", integer: true, min: 1, max: MAX_CHUNKS },
				filename: { type: "string", optional: true, max: 200 },
				data: { type: "string", max: MAX_CHUNK_BASE64 }
			},
			async handler(ctx) {
				await ctx.call("admin.verifyAdmin", { level: "platform" });

				const { uploadId, index, total, filename, data } = ctx.params;
				if (index >= total) throw new LogiksError("index must be less than total", 400, "INVALID_CHUNK");
				if (!/^[A-Za-z0-9+/=]*$/.test(data)) throw new LogiksError("data must be base64", 400, "INVALID_CHUNK");

				await putChunk(chunkKey(ctx, uploadId, index), data);
				await putChunk(chunkKey(ctx, uploadId, "meta"), JSON.stringify({ total, filename: filename || null }));

				return { status: "success", uploadId, index, total };
			}
		},

		install: {
			rest: {
				method: "POST",
				path: "/"
			},
			params: {
				source: { type: "enum", values: ["repo", "url", "zip"] },
				nodeId: { type: "string", optional: true },
				nodeIds: { type: "array", items: "string", optional: true, max: 20 },
				url: { type: "string", optional: true, max: 500 },
				ref: { type: "string", optional: true, max: 100 },
				uploadId: { type: "string", optional: true, pattern: UPLOAD_ID },
				name: { type: "string", optional: true, max: 100 },
				replace: { type: "boolean", optional: true }
			},
			async handler(ctx) {
				await ctx.call("admin.verifyAdmin", { level: "platform" });

				const { source, url, ref, uploadId, name, replace } = ctx.params;
				const ids = await workers(ctx, targetIds(ctx.params));

				let action, params, cleanup = null;
				if (source === "repo" || source === "url") {
					if (!url) throw new LogiksError("url is needed", 400, "URL_REQUIRED");
					action = source === "repo" ? "worker.install.fromRepo" : "worker.install.fromUrl";
					params = source === "repo" ? { url, ref, name, replace } : { url, name, replace };
				} else {
					if (!uploadId) throw new LogiksError("uploadId is needed. Send the file with chunk first.", 400, "UPLOAD_REQUIRED");
					const { meta, content } = await assemble(ctx, uploadId);
					action = "worker.install.fromArchive";
					params = { content, filename: meta.filename || undefined, name, replace };
					cleanup = () => dropUpload(ctx, uploadId, meta.total);
				}

				const results = await onEach(ctx, ids, async nodeId => {
					const result = await ctx.call(action, params, { nodeID: nodeId, timeout: 15 * 60 * 1000 });
					_WORKERS.audit(ctx, action, nodeId, result.plugin || name || url || "-", { url, ref, name, replace, source });
					return result;
				});

				// The upload is kept when a worker failed, so the install can be tried again without sending the file again
				const allDone = results.every(r => !r.error);
				if (cleanup && allDone) await cleanup();
				return { status: allDone ? "success" : "partial", results };
			}
		},

		records: {
			rest: {
				method: "GET",
				path: "/records"
			},
			params: { nodeId: { type: "string", optional: true } },
			async handler(ctx) {
				const answers = await _WORKERS.callWorkers(ctx, "worker.install.installs", {});
				return { workers: answers.map(a => ({ nodeId: a.nodeId, error: a.error, installs: a.result?.installs || [] })) };
			}
		},

		rollback: {
			rest: {
				method: "POST",
				path: "/rollback"
			},
			params: { nodeId: "string", plugin: "string" },
			async handler(ctx) {
				return await _WORKERS.callWorker(ctx, "worker.install.rollback", { plugin: ctx.params.plugin });
			}
		},

		transfer: {
			rest: {
				method: "POST",
				path: "/transfer"
			},
			params: {
				from: "string",
				to: { type: "array", items: "string", min: 1, max: 20 },
				plugin: { type: "string", optional: true },
				source: { type: "enum", values: ["plugins", "trash"], optional: true },
				deleted: { type: "string", optional: true },
				mode: { type: "enum", values: ["copy", "move"], optional: true },
				name: { type: "string", optional: true },
				replace: { type: "boolean", optional: true }
			},
			async handler(ctx) {
				await ctx.call("admin.verifyAdmin", { level: "platform" });

				const { from, plugin, name, replace } = ctx.params;
				const source = ctx.params.source || "plugins";
				const mode = ctx.params.mode || "copy";
				const to = [...new Set(ctx.params.to)];

				if (source === "plugins" && !plugin) throw new LogiksError("plugin is needed", 400, "PLUGIN_REQUIRED");
				if (source === "trash" && !ctx.params.deleted) throw new LogiksError("deleted is needed", 400, "DELETED_REQUIRED");
				if (to.includes(from)) throw new LogiksError("The plugin is already on that worker. To copy it there under another name use plugins/copy.", 400, "SAME_WORKER");
				if (mode === "move" && source === "trash") throw new LogiksError("A deleted plugin is restored, not moved. Use mode copy.", 400, "INVALID_MODE");
				await workers(ctx, [from, ...to]);

				const packed = await ctx.call("worker.install.pack", { plugin, source, deleted: ctx.params.deleted }, { nodeID: from, timeout: 5 * 60 * 1000 });
				const installName = name || packed.name;

				const results = await onEach(ctx, to, async nodeId => {
					const result = await ctx.call("worker.install.fromArchive", {
						content: packed.content,
						filename: `${packed.name}.tar.gz`,
						from: `worker:${from}`,
						name: installName,
						replace
					}, { nodeID: nodeId, timeout: 15 * 60 * 1000 });
					_WORKERS.audit(ctx, "worker.install.fromArchive", nodeId, installName, { from, source, mode });
					return result;
				});

				// A move removes the original only when it arrived everywhere. It goes to the deleted plugins of its worker.
				let removed = false;
				if (mode === "move" && results.every(r => !r.error)) {
					await ctx.call("worker.plugins.delete", { plugin }, { nodeID: from });
					_WORKERS.audit(ctx, "worker.plugins.delete", from, plugin, { movedTo: to });
					removed = true;
				}

				return { status: results.every(r => !r.error) ? "success" : "partial", plugin: installName, mode, removedFromSource: removed, results };
			}
		}
	}
};
