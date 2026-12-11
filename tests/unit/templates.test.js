"use strict";

// Template engine: no file access from Liquid, tolerant query lists, escaped default output.

require("../../api/helpers/misc");
const TEMPLATES = require("../../api/helpers/templates");

const render = (engine, template, queries = [], data = {}) =>
	TEMPLATES.process(engine, template, queries, data, {}, {});

describe("TEMPLATES", () => {
	let previous;

	beforeAll(() => {
		previous = { QUERY: global.QUERY, _DB: global._DB };
		global.QUERY = { parseQuery: jest.fn(async () => "SELECT 1") };
		global._DB = {
			db_query: jest.fn(async () => ({ results: [{ name: "<b>A</b>" }] })),
			db_findOne: jest.fn()
		};
	});
	afterAll(() => Object.assign(global, previous));
	beforeEach(() => {
		jest.clearAllMocks();
		jest.spyOn(console, "error").mockImplementation(() => {});
	});
	afterEach(() => console.error.mockRestore());

	test.each([
		"{% include 'package.json' %}",
		"{% render 'package.json' %}",
		"{% layout 'package.json' %}",
		"{% include '../../package.json' %}",
		`{% include '${__filename}' %}`
	])("liquid cannot read files: %s", async (template) => {
		await expect(render("liquid", template)).rejects.toThrow(/Template processing failed/);
	});

	test.each([null, "", "\n", []])("no queries to run for %j", async (queries) => {
		await expect(render("default", "ok", queries)).resolves.toBe("ok");
		expect(global.QUERY.parseQuery).not.toHaveBeenCalled();
	});

	test("blank lines in a stored sql_source are skipped", async () => {
		global._DB.db_findOne.mockResolvedValue({
			template_engine: "default", template_content: "ok", template_style: "", sql_source: '{"table":"a"}\r\n\r\n{"table":"b"}\n'
		});
		await TEMPLATES.loadTemplate("X", {}, { meta: { user: { guid: "g" } } });
		expect(global.QUERY.parseQuery).toHaveBeenCalledTimes(2);
	});

	test("default engine escapes substituted values but not the template", async () => {
		await expect(render("default", "<p>{{title}} ${$.0[0].name}</p>", [{}], { title: '<i>"x"</i>' }))
			.resolves.toBe("<p>&lt;i&gt;&quot;x&quot;&lt;/i&gt; &lt;b&gt;A&lt;/b&gt;</p>");
	});

	test("default engine reads DATA by short and prefixed name", async () => {
		await expect(render("default", "{{title}}|{{DATA.title}}|${$.DATA.title}|{{missing}}|%missing%", [], { title: "Hi" }))
			.resolves.toBe("Hi|Hi|Hi||%missing%");
	});

	test("_replace without a formatter leaves values untouched", () => {
		expect(_replace("{{v}}", { v: "<a>" })).toBe("<a>");
	});
});
