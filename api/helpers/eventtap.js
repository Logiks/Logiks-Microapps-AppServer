// Records the events fired in the cluster in the table log_sysevents (logdb): the event, who fired it
// (node, service, action, plugin, user) and what it carried.
//
// It is a Moleculer middleware, so it sees every emit and broadcast made on this node. The workers have the
// same middleware (Microapps-Worker-NodeJS/helpers/eventtap.js) and send what they saw here in the event
// logs.event, so this gateway writes the rows of the whole cluster.
//
// Switch on with ENABLE_EVENT_LOG=true. EVENT_LOG_EXCLUDE lists events to leave out, with * as a wildcard
// (default: logs.*, system.request_completed, which are fired for every request and have tables of their own).
// Events starting with $ are Moleculer's own and are never recorded. Passwords, keys and tokens, and personal data
// (emails, phone and card numbers, addresses, ids) are replaced by *** or a label like [email], and a payload is
// cut at EVENT_LOG_PAYLOAD_BYTES (default 8000). Events older than EVENT_LOG_DAYS (default 30) are deleted.
// 
// Rows are written in the background every 2 seconds, many in one INSERT, so a busy server is not slowed down.

"use strict";

const TABLE = "log_sysevents";
const FLUSH_MS = 2000;
const MAX_BUFFER = 10000;
const CHUNK = 200;
const CLEAN_UP_MS = 6 * 3600 * 1000;
const COLUMNS = ["guid", "event_name", "event_type", "source_node", "source_service", "source_action", "plugin", "appid", "user_id", "trace_id", "payload", "payload_size", "created_by", "created_on"];

let nodeID = "";
let buffer = [];
let dropped = 0;
let complained = false;

const enabled = () => process.env.ENABLE_EVENT_LOG === "true";
const text = (value, max) => String(value ?? "").slice(0, max);

// Events which are not recorded
function excluded(name) {
	if (name.startsWith("$") || name === "logs.event") return true;

	const list = process.env.EVENT_LOG_EXCLUDE ?? "logs.*,system.request_completed";
	return list.split(",").map(p => p.trim()).filter(Boolean).some(pattern =>
		new RegExp("^" + pattern.split("*").map(s => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*") + "$").test(name));
}

// Keys whose value is always hidden: passwords, keys, tokens, and personal data
const HIDDEN_KEY = /pass(word|wd)?$|pwd|token|secret|authorization|cookie|api[-_]?key|private[-_]?key|otp|cvv|card|e-?mail|phone|mobile|msisdn|ssn|aadhaar|passport|dob|birth|address|first[-_]?name|last[-_]?name|full[-_]?name|surname|iban|account[-_]?(no|number)|pan[-_]?(no|number|card)/i;

// Personal data and secrets inside any text value
const TEXT_PATTERNS = [
	[/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[email]"],
	[/\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]*/g, "[token]"],
	[/\bBearer\s+[\w.~+\/-]+=*/gi, "Bearer ***"],
	// 40 or more letters and digits in a row, with at least one of each (a plain long word or a path is not a token)
	[/\b[A-Za-z0-9+_-]{40,}={0,2}/g, found => (/\d/.test(found) && /[A-Za-z]/.test(found) ? "[token]" : found)],
	[/\b[6-9]\d{9}\b/g, "[phone]"],
	[/\b\d{3}-\d{2}-\d{4}\b/g, "[id]"],
	[/\b\d{4} \d{4} \d{4}\b/g, "[id]"],
	[/\+\d[\d\s().-]{8,}\d|\(?\b\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}\b/g, "[phone]"]
];

// Card numbers: 13 to 19 digits (spaces and dashes allowed) which pass the Luhn check, so ids and timestamps stay
function hideCards(text) {
	return text.replace(/\b(?:\d[ -]?){12,18}\d\b/g, found => {
		const digits = found.replace(/\D/g, "");
		let sum = 0;
		for (let i = 0; i < digits.length; i++) {
			let d = Number(digits[digits.length - 1 - i]);
			if (i % 2 === 1 && (d *= 2) > 9) d -= 9;
			sum += d;
		}
		return sum % 10 === 0 ? "[card]" : found;
	});
}

function redactText(text) {
	return TEXT_PATTERNS.reduce((t, [pattern, label]) => t.replace(pattern, label), hideCards(text));
}

// A copy of the payload which is safe to keep: secrets and personal data hidden, and not too deep or too long
function clean(value, depth = 0) {
	if (value === null || typeof value !== "object") return typeof value === "string" ? redactText(value.slice(0, 500)) : value;
	if (depth >= 4) return "...";
	if (Array.isArray(value)) return value.slice(0, 20).map(v => clean(v, depth + 1));

	return Object.fromEntries(Object.entries(value).slice(0, 50)
		.map(([key, v]) => [key, HIDDEN_KEY.test(key) ? "***" : clean(v, depth + 1)]));
}

// The row for one event, or null when it is not recorded. opts.parentCtx is the context of the action
// which fired the event, when there is one.
function describe(node, eventName, payload, opts, type, pluginNames = []) {
	if (!enabled() || typeof eventName !== "string" || excluded(eventName)) return null;

	const parent = opts && opts.parentCtx;
	const user = parent?.meta?.user;
	const service = parent?.service?.name || parent?.action?.name?.split(".").slice(0, -1).join(".") || "";

	let body = "";
	try {
		body = JSON.stringify(clean(payload)) || "";
	} catch (err) {
		body = "(not readable)";
	}
	const max = Number(process.env.EVENT_LOG_PAYLOAD_BYTES || 8000);

	return {
		event_name: eventName,
		event_type: type,
		source_node: node,
		source_service: service,
		source_action: parent?.action?.name || "",
		plugin: (payload && (payload.plugin || payload.pluginid)) || pluginNames.find(p => p.toLowerCase() === service.toLowerCase()) || "",
		appid: parent?.meta?.appInfo?.appid || "",
		user_id: user?.userId || user?.username || "",
		trace_id: parent?.requestID || "",
		payload: body.length > max ? body.slice(0, max) + "...(cut)" : body,
		payload_size: body.length,
		created_on: new Date().toISOString().slice(0, 19).replace("T", " ")
	};
}

// Rows from this node or from the workers (logs.event). Only known fields are kept, cut to the size of the column.
function record(rows) {
	for (const row of Array.isArray(rows) ? rows.slice(0, 500) : []) {
		if (!row || typeof row.event_name !== "string") continue;

		buffer.push({
			guid: "-",
			event_name: text(row.event_name, 200),
			event_type: text(row.event_type, 20),
			source_node: text(row.source_node, 200),
			source_service: text(row.source_service, 200),
			source_action: text(row.source_action, 200),
			plugin: text(row.plugin, 150),
			appid: text(row.appid, 50),
			user_id: text(row.user_id, 155),
			trace_id: text(row.trace_id, 64),
			payload: text(row.payload, 9000),
			payload_size: Number(row.payload_size) || 0,
			created_on: text(row.created_on, 19),
			created_by: text(row.user_id, 155) || "-"
		});
	}
	if (buffer.length > MAX_BUFFER) {
		dropped += buffer.length - MAX_BUFFER;
		buffer = buffer.slice(-MAX_BUFFER);
	}
}

// Writes what is waiting, many rows in one INSERT. A chunk which cannot be written is dropped, the log must never
// hold up the server.
async function flush() {
	const rows = buffer;
	buffer = [];

	for (let i = 0; i < rows.length; i += CHUNK) {
		const chunk = rows.slice(i, i + CHUNK);
		const sql = `INSERT INTO ${TABLE} (${COLUMNS.join(", ")}) VALUES ` + chunk.map(() => `(${COLUMNS.map(() => "?").join(", ")})`).join(", ");

		try {
			const result = await _DB.db_query("logdb", sql, chunk.flatMap(row => COLUMNS.map(c => row[c] ?? null)));
			if (!result || result.status === "error") throw new Error(result?.err_message || "database not connected");
		} catch (err) {
			if (!complained) console.error("EVENT_LOG write failed", err.message);
			complained = true;
		}
	}
}

// Deletes the events older than EVENT_LOG_DAYS (default 30, 0 keeps them for ever)
async function cleanUp() {
	const days = Number(process.env.EVENT_LOG_DAYS ?? 30);
	if (!enabled() || !(days > 0)) return;

	const before = new Date(Date.now() - days * 86400 * 1000).toISOString().slice(0, 19).replace("T", " ");
	try {
		await _DB.db_query("logdb", `DELETE FROM ${TABLE} WHERE created_on < ?`, [before]);
	} catch (err) {
		console.error("EVENT_LOG clean up failed", err.message);
	}
}

module.exports = {
	TABLE,

	initialize: function() {
		const timer = setInterval(() => { if (buffer.length) flush(); }, FLUSH_MS);
		timer.unref();

		// Old events are deleted now and then. Every gateway does it, deleting twice does no harm.
		setTimeout(cleanUp, 60 * 1000).unref();
		setInterval(cleanUp, CLEAN_UP_MS).unref();
	},

	flush,
	cleanUp,
	record,
	describe,
	excluded,
	pending: () => ({ waiting: buffer.length, dropped }),

	middleware: {
		created(broker) {
			nodeID = broker.nodeID;
		},
		emit(next) {
			return (eventName, payload, opts) => {
				record([describe(nodeID, eventName, payload, opts, "emit")].filter(Boolean));
				return next(eventName, payload, opts);
			};
		},
		broadcast(next) {
			return (eventName, payload, opts) => {
				record([describe(nodeID, eventName, payload, opts, "broadcast")].filter(Boolean));
				return next(eventName, payload, opts);
			};
		}
	}
};
