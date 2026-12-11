# 13. Template Engine

`TEMPLATES` ([templates.js](../api/helpers/templates.js)) renders stored or inline templates into text, usually HTML, for printable documents and outbound messages. A template can pull its own data with JSON queries and combine it with values from the request.

## 13.1 Engines

| `template_engine` | Library | Output of values |
|---|---|---|
| `ejs` (column default) | [EJS](https://ejs.co) | `<%= %>` escapes, `<%- %>` does not |
| `handlebars` | [Handlebars](https://handlebarsjs.com) | `{{ }}` escapes, `{{{ }}}` does not |
| `pug` | [Pug](https://pugjs.org) | `=` escapes, `!=` does not |
| `liquid` or `liquidjs` | [LiquidJS](https://liquidjs.com) | `{{ }}` escapes, `{{ \| raw }}` does not |
| `default` | built-in `_replace` | Always escapes |

The engine name is case-insensitive. An empty or unrecognised name falls back to `default`. `TEMPLATES.listEngines()` returns the list.

## 13.2 Stored templates

Stored templates live in the `do_templates` table of `appdb`.

| Column | Used for |
|---|---|
| `template_code` | Lookup key |
| `guid` | Tenant. Must equal the calling user's `guid` |
| `blocked` | Only rows with `'false'` are loaded. If several rows match, the highest `id` wins |
| `template_engine` | One of the engines above |
| `template_content` | The template source |
| `template_style` | CSS, prepended to the output inside `<style>` |
| `sql_source` | JSON queries, one per line |
| `params` | JSON object of default values |
| `subject` | Returned as is. It is not rendered |

The `engine` column (default `print`) is separate from `template_engine` and is not read during rendering.

### Queries in `sql_source`

Each line is one complete [JSON query](07-helpers-and-controllers.md#query--dynamic--saved-queries-queryjs). Line 1 becomes result set `0`, line 2 result set `1`, and so on.

```text
{"table":"orders","columns":"id,customer,total","where":{"id":"#order_id#"}}
{"table":"order_items","columns":"name,qty,price","where":{"order_id":"#order_id#"}}
```

- Blank lines are ignored. A template with no queries can leave `sql_source` empty or `NULL`.
- A query cannot span several lines.
- Stored queries always run against `appdb`.

## 13.3 Data available to a template

| Name | Content |
|---|---|
| `0`, `1`, … | Array of rows from each query |
| `DATA` | Merged values: stored `params`, then `data`, then request params, then request meta. Later sources win |

`sessionId` and `user` are removed from the params and data, but request meta is merged afterwards, so `DATA` can still contain both. Do not dump `DATA` into output.

### Reading the data in each engine

Result sets have numeric names, so each engine needs its own syntax. All examples print the `name` of every row in the first query, then `DATA.title`.

**EJS**

```ejs
<% locals["0"].forEach(row => { %>
  <p><%= row.name %></p>
<% }) %>
<h1><%= DATA.title %></h1>
```

**Handlebars**

```handlebars
{{#each [0]}}
  <p>{{name}}</p>
{{/each}}
<h1>{{DATA.title}}</h1>
```

**Pug**

```pug
each row in locals["0"]
  p= row.name
h1= DATA.title
```

**Liquid**

```liquid
{% for row in ["0"] %}
  <p>{{ row.name }}</p>
{% endfor %}
<h1>{{ DATA.title }}</h1>
```

**Default**

The `default` engine only substitutes values. It has no loops or conditions. Values in `DATA` can be named directly, and rows are reached with a JSON path, which starts with `$.`:

```text
Hello ${$.0[0].name}, your reference is {{title}}
```

- `{{title}}` and `{{DATA.title}}` read the same value.
- `{{…}}`, `${…}`, `#…#` and `%…%` are interchangeable, except that an unknown `%…%` is left as written.
- A path that matches several values joins them with commas.
- Every substituted value is HTML escaped, including in plain-text messages. There is no raw form: use another engine to insert HTML.
- Any text between two `#` characters is treated as a variable, which can damage CSS colours such as `#fff`. Use another engine for styled HTML. (`template_style` is added after rendering, so it is not affected.)

## 13.4 Calling the engine

### Over HTTP

```
GET /api/template/:templatecode?order_id=42
```

Request params are passed to the template. The response is:

```json
{ "template": "<style>…</style>…", "subject": "Your order" }
```

### Stored template from server code

```js
const { content, subject } = await TEMPLATES.loadTemplate("ORDER_RECEIPT", { order_id: 42 }, ctx);
```

`ctx.meta.user.guid` is required. It throws `Template not found: <code>` when no row matches.

### Inline template

```js
const html = await TEMPLATES.process(
	"liquid",                                  // engine
	"<h1>{{ DATA.title }}</h1>",               // template source
	[],                                        // queries: objects or JSON strings
	{ title: "Monthly report" },               // data
	{},                                        // default params
	ctx
);
```

An empty template returns `""`. When passing query objects, `dbkey` selects the database (default `appdb`). Engine errors are rethrown as `Template processing failed [<engine>]: …`.

### In messages

Pass `template_code` to `MESSAGING.sendMessage`. The rendered content becomes the body, and the stored `subject` is used when the message has none.

```js
await MESSAGING.sendMessage("email", { template_code: "ORDER_RECEIPT", data: { order_id: 42 }, /* recipient fields */ }, ctx);
```

Notification topics (`sys_notifications.body_template`) do not use these engines. They go through `_replace` only.

## 13.5 Security

**Treat anyone who can edit `do_templates` as having server access.**

- EJS and Pug templates can run any JavaScript in the server process.
- Liquid has no file system access: `{% include %}`, `{% render %}` and `{% layout %}` fail.
- `default` escapes the values it inserts. The template source itself is output unchanged.

Do not accept template source from end users.

## 13.6 Limits and caching

- Compiled `ejs`, `handlebars`, `pug` and `liquid` templates are cached in memory, keyed by engine and source. The cache holds 500 entries and drops the least recently used. Editing a template takes effect immediately.
- Queries run on every render, one after another.
- Partials, layouts and includes across stored templates are not supported.
- The engine produces text. It does not create PDF files.
