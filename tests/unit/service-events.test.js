"use strict";

// Moleculer 0.15 calls an event handler with the context, and the payload is ctx.params. A handler written as
// handler(payload, nodeId) gets the context as its payload, so it reads undefined from it and does nothing useful.

const fs = require("fs");
const path = require("path");

const SERVICES_DIR = path.resolve(__dirname, "../../api/services");

function findServiceFiles(dir) {
	return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) return findServiceFiles(full);
		return entry.isFile() && entry.name.endsWith(".service.js") ? [full] : [];
	});
}

const handlers = findServiceFiles(SERVICES_DIR).flatMap((file) => {
	const events = require(file).events || {};

	return Object.entries(events).map(([name, def]) => [
		`${path.relative(SERVICES_DIR, file)} ${name}`,
		typeof def === "function" ? def : def.handler
	]);
});

describe("service event handlers", () => {
	test("there are event handlers to check", () => {
		expect(handlers.length).toBeGreaterThan(0);
	});

	test.each(handlers)("%s takes the context only", (_label, handler) => {
		const firstParam = Function.prototype.toString.call(handler).match(/^[^(]*\(\s*([^),=\s]*)/)?.[1];

		expect(handler.length).toBeLessThanOrEqual(1);
		if (handler.length === 1) expect(firstParam).toBe("ctx");
	});
});
