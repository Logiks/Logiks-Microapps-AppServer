"use strict";

module.exports = {
	name: "query",

	actions: {
		//Direct Query through API, will need Restricted API Access
		query: {
			rest: {
				method: "POST",
				path: "/"
			},
            params: {
				// dbkey: "string",
                query: "object",
				// filter: "object",
            },
			async handler(ctx) {
				//Add additioanl restrictions for running the queries recieved through this channel
				if(!isDevelopment) {
					throw new LogiksError(
						"Restricted, Only Development Environment has access to this API",
						404,
						"RESTRICTED_ENVIRONMENT"
					);
				}
				
				if(!ctx.params.dbkey) ctx.params.dbkey = "appdb";
				sanitizeQueryParams(ctx);

				var queryObj = ctx.params.query;
				var hasDistinct = false;

				if(!ctx.params.query.page) ctx.params.query.page = 0;
				if(!ctx.params.query.limit) ctx.params.query.limit = 0;

				var queryObjCount = generateCountSQL(queryObj);

				if(typeof queryObj.columns == "string") {
					if(queryObj.columns.toLowerCase().includes("distinct")) {
						hasDistinct = true;
					}
				}

				if(!queryObj.column && queryObj.cols) queryObj.column = (typeof queryObj.cols === "string") ? queryObj.cols : queryObj.cols.join(", ");
				if(ctx.params.page) queryObj.page = ctx.params.page;
				if(ctx.params.limit) queryObj.limit = ctx.params.limit;
				if(ctx.params.orderby) queryObj.orderby = ctx.params.orderby;
				if(ctx.params.groupby) {
					queryObj.groupby = ctx.params.groupby;
					queryObjCount.groupby = ctx.params.groupby;
				}

				try {
					queryObj.offset = parseInt(queryObj.page)*parseInt(ctx.params.limit);
				} catch(e) {
					queryObj.offset = 0;
				}

				//ctx.params.filter[col] = [ctx.params.stxt, "like"];.split("LIMIT")[0].split("ORDER")[0].split("GROUP")[0]
				if(ctx.params.stxt && ctx.params.cols) {
					const stxtWhere = processStxt(ctx.params.stxt, queryObj, ctx.params.cols);
					if(stxtWhere.length>0) {
						ctx.params.filter[stxtWhere] = "RAW";
					}
				}

				const sqlQuery = await QUERY.parseQuery(queryObj, ctx.params.filter, _.extend({}, _.omit(ctx.params, ["sessionId", "user"]), ctx.meta));
				var sqlQueryCount = await QUERY.parseQuery(queryObjCount, ctx.params.filter, _.extend({}, _.omit(ctx.params, ["sessionId", "user"]), ctx.meta));
				sqlQueryCount = prepareCountQuery(sqlQueryCount);

				const dbkey = queryObj.dbkey?queryObj.dbkey:(ctx.params.dbkey?ctx.params.dbkey:"appdb");
				
				const dbResponse = await _DB.db_query(dbkey, sqlQuery, {});
				const dbData = dbResponse?.results || [];

				const dbResponseCount = await _DB.db_query(dbkey, sqlQueryCount, {});
				var dbDataCount = dbResponseCount?.results || [{".count": 0}];

				if(dbResponseCount?.results?.length>1) {
					dbDataCount = dbResponseCount?.results.length;
				// } else if((queryObj.groupby && queryObj.groupby.length>0) || hasDistinct) {
				// 	dbDataCount = [{".count": dbData?.length || 0}];
				// 	dbDataCount = (dbDataCount && dbDataCount[0])?(dbDataCount[0]['count'] || dbDataCount[0]['.count'] || 0):0;
				} else {
					dbDataCount = (dbDataCount && dbDataCount[0])?(dbDataCount[0]['count'] || dbDataCount[0]['.count'] || 0):0;
				}

				return {
					"data": dbData,
					"err_code": dbResponse.err_code,
					"err_message": dbResponse.err_message,
					"page": ctx.params.query.page,
					"limit": ctx.params.query.limit,
					// "max": dbDataCount[0]['count'] || dbDataCount[0]['.count'] || 0
					"max": (dbDataCount && dbDataCount[0])?(dbDataCount[0]['count'] || dbDataCount[0]['.count'] || 0):0
				};
			}
		},
		//View SQL Query without running, will need Restricted API Access
		queryRaw: {
			rest: {
				method: "POST",
				path: "/raw"
			},
            params: {
				// dbkey: "string",
                query: "object",
				// filter: "object",
            },
			async handler(ctx) {
				if(!isDevelopment) {
					throw new LogiksError(
						"Restricted, Only Development Environment has access to this API",
						404,
						"RESTRICTED_ENVIRONMENT"
					);
				}
				if(!ctx.params.dbkey) ctx.params.dbkey = "appdb";
				sanitizeQueryParams(ctx);

				if(!ctx.params.query.page) ctx.params.query.page = 0;
				if(!ctx.params.query.limit) ctx.params.query.limit = 0;

				if(ctx.params.stxt && ctx.params.cols) {
					const stxtWhere = processStxt(ctx.params.stxt, ctx.params.query, ctx.params.cols);
					if(stxtWhere.length>0) {
						ctx.params.filter[stxtWhere] = "RAW";
					}
				}

				const sqlQuery = await QUERY.parseQuery(ctx.params.query, ctx.params.filter, _.extend({}, _.omit(ctx.params, ["sessionId", "user"]), ctx.meta));

				return {
					"QUERY": sqlQuery
				};
			}
		},
		//View SQL Query without running, will need Restricted API Access
		viewQuery: {
			rest: {
				method: "POST",
				path: "/view"
			},
            params: {
				// dbkey: "string",
				queryid: "string",
                filter: "object"
				// page
				// limit
				// orderby
				// groupby
            },
			async handler(ctx) {
				if(!isDevelopment) {
					throw new LogiksError(
						"Restricted, Only Development Environment has access to this API",
						404,
						"RESTRICTED_ENVIRONMENT"
					);
				}

				sanitizeQueryParams(ctx);

				ctx.params.refid = ctx.params.refid1 ?? ctx.params.refid;

				const queryObj = await QUERY.getQueryByID(ctx.params.queryid, ctx.meta.user, ctx);

				if(!queryObj) {
					throw new LogiksError(
						"QueryID Not Found",
						404,
						"INVALID_QUERYID",
						ctx.params.queryid
					);
				}

				if(!queryObj.page) queryObj.page = 0;
				if(!queryObj.limit) queryObj.limit = 0;

				if(ctx.params.page) queryObj.page = ctx.params.page;
				if(ctx.params.limit) queryObj.limit = ctx.params.limit;
				if(ctx.params.orderby) queryObj.orderby = ctx.params.orderby;
				if(ctx.params.groupby) queryObj.groupby = ctx.params.groupby;

				if(ctx.params.stxt && ctx.params.cols) {
					const stxtWhere = processStxt(ctx.params.stxt, queryObj, ctx.params.cols);
					if(stxtWhere.length>0) {
						ctx.params.filter[stxtWhere] = "RAW";
					}
				}

				const sqlQuery = await QUERY.parseQuery(queryObj, ctx.params.filter, _.extend({}, _.omit(ctx.params, ["sessionId", "user"]), ctx.meta));

				return {
					"query": queryObj,
					"sql": sqlQuery
				};
			}
		},
		storeQuery: {
			rest: {
				method: "POST",
				path: "/save"
			},
            params: {
				// dbkey: "string",
				query: "object",
				srcid: "string",
				// moduleid: "string",
            },
			async handler(ctx) {
				if(!isDevelopment) {
					throw new LogiksError(
						"Restricted, Only Development Environment has access to this API",
						404,
						"RESTRICTED_ENVIRONMENT"
					);
				}
				if(!ctx.params.dbkey) ctx.params.dbkey = "appdb";

				ctx.params.query['dbkey'] = ctx.params.dbkey;

				var srcId = ctx.params.srcid.split(".");
				const moduleId = srcId[0];
				// var tblArr = ctx.params.query.table.split("_");

				const queryID = await QUERY.storeQuery(ctx.params.query, ctx.meta.user, false, {moduleId: moduleId, objId: ctx.params.srcid}, ctx);

				return {
					"status": "success",
					"queryid": queryID
				};
			}
		},

		//Run Query
		runQuery: {
			rest: {
				method: "POST",
				path: "/run"
			},
            params: {
				// dbkey: "string",
				queryid: "string",
                filter: "object"
				// page
				// limit
				// orderby
				// groupby
            },
			async handler(ctx) {
				sanitizeQueryParams(ctx);

				ctx.params.refid = ctx.params.refid1 ?? ctx.params.refid;

				var queryObjOne = await QUERY.getQueryByID(ctx.params.queryid, ctx.meta.user, ctx);

				if(!queryObjOne) {
					const queryObj = await QUERY.getSavedQuery(ctx.params.queryid, ctx);
					if(!queryObj) {
						throw new LogiksError(
							"QueryID Not Found",
							404,
							"INVALID_QUERYID",
							ctx.params.queryid
						);
					}
					queryObjOne = queryObj.json_query;
					queryObjOne.dbkey = (queryObj.dbkey!="*"?queryObj.dbkey:"appdb");
					ctx.params = _.extend(ctx.params, queryObj.params || {});
					
					if(isDevelopment) ctx.params.DEBUG = queryObj.debug;
				}

				var hasDistinct = false;
				var queryObj = _.cloneDeep(queryObjOne);

				if(!queryObj.page) queryObj.page = 0;
				if(!queryObj.limit) queryObj.limit = 0;

				
				var queryObjCount = generateCountSQL(queryObj);

				if(typeof queryObj.columns == "string") {
					if(queryObj.columns.toLowerCase().includes("distinct")) {
						hasDistinct = true;
					}
				}

				if(!queryObj.column && queryObj.cols) queryObj.column = (typeof queryObj.cols === "string") ? queryObj.cols : queryObj.cols.join(", ");
				
				if(ctx.params.page) queryObj.page = ctx.params.page;
				if(ctx.params.limit) queryObj.limit = ctx.params.limit;
				if(ctx.params.orderby) queryObj.orderby = ctx.params.orderby;
				if(ctx.params.groupby) {
					queryObj.groupby = ctx.params.groupby;
					queryObjCount.groupby = ctx.params.groupby;
				}

				try {
					queryObj.offset = parseInt(queryObj.page)*parseInt(ctx.params.limit);
				} catch(e) {
					queryObj.offset = 0;
				}

				//ctx.params.filter[col] = [ctx.params.stxt, "like"];
				if(ctx.params.stxt && ctx.params.cols) {
					const stxtWhere = processStxt(ctx.params.stxt, queryObj, ctx.params.cols);
					if(stxtWhere.length>0) {
						ctx.params.filter[stxtWhere] = "RAW";
					}
				}

				const sqlQuery = await QUERY.parseQuery(queryObj, ctx.params.filter, _.extend({}, _.omit(ctx.params, ["sessionId", "user"]), ctx.meta));
				var sqlQueryCount = await QUERY.parseQuery(queryObjCount, ctx.params.filter, _.extend({}, _.omit(ctx.params, ["sessionId", "user"]), ctx.meta));
				sqlQueryCount = prepareCountQuery(sqlQueryCount);
				
				const dbkey = queryObj.dbkey?queryObj.dbkey:(ctx.params.dbkey?ctx.params.dbkey:"appdb");

				const dbResponse = await _DB.db_query(dbkey, sqlQuery, {});
				const dbData = dbResponse?.results || [];

				const dbResponseCount = await _DB.db_query(dbkey, sqlQueryCount, {});
				var dbDataCount = dbResponseCount?.results || [{".count": 0}];

				if(dbResponseCount?.results?.length>1) {
					dbDataCount = dbResponseCount?.results.length;
				// } else if((queryObj.groupby && queryObj.groupby.length>0) || hasDistinct) {
				// 	dbDataCount = [{".count": dbData?.length || 0}];
				// 	dbDataCount = (dbDataCount && dbDataCount[0])?(dbDataCount[0]['count'] || dbDataCount[0]['.count'] || 0):0;
				} else {
					dbDataCount = (dbDataCount && dbDataCount[0])?(dbDataCount[0]['count'] || dbDataCount[0]['.count'] || 0):0;
				}

				return {
					"data": dbData,
					"err_code": dbResponse.err_code,
					"err_message": dbResponse.err_message,
					"page": queryObj.page,
					"limit": queryObj.limit,
					"max": dbDataCount
				};
			}
		}
	}
};

function processStxt(stx, queryObj, cols) {
	if(!queryObj.alias) queryObj.alias = {};
	if(stx && cols) {
		var searchQuery = [];
		if(typeof cols === "string") cols = cols.split(",");
		_.each(cols, function(col){
			if(col.includes("*")) return;
			if(col.includes(" as ")) col = col.split(" as ")[0].trim();
			const table = col.split(".")[0].trim();
			
			if(queryObj.alias[col]) col = queryObj.alias[col];

			// col comes from request params and is placed in SQL unquoted, so only plain identifiers are allowed
			if(!/^[A-Za-z0-9_.`]+$/.test(col)) return;

			if(queryObj.table.includes(table))
				searchQuery.push(`${_DB.db_clean_key(col)} like '%${_DB.db_clean_key(stx)}%'`);
			else if(queryObj.join && Array.isArray(queryObj.join)) {
				searchQuery.push(`${_DB.db_clean_key(col)} like '%${_DB.db_clean_key(stx)}%'`);
				// queryObj.join.forEach((joinObj, k) => {
				// 	if(joinObj.query.includes(table)) {
				// 		const newWhere = {};
				// 		newWhere[`${_DB.db_clean_key(col)} like '%${_DB.db_clean_key(stx)}%'`] = "RAW";
						
				// 		if(!queryObj.join[k].where) queryObj.join[k].where = {};
						
				// 		queryObj.join[k].where = {...queryObj.join[k].where, ...newWhere};
				// 	}
				// });
			}
		});

		if(searchQuery.length>0) {
			return `(${searchQuery.join(" OR ")})`;
		}
	}

	return "";
}

function generateCountSQL(queryObj) {
	var queryObjCount = _.cloneDeep(queryObj);
	if(queryObj.cols_count && queryObj.cols_count.length>0) {
		queryObjCount.column = (typeof queryObj.cols_count === "string") ? queryObj.cols_count : queryObj.cols_count.join(", ");
	} else {
		queryObjCount.column = "1";//"count(*) as count";
	}

	queryObjCount.offset = 0;

	if(typeof queryObjCount.columns == "string") {
		if(queryObjCount.columns.toLowerCase().includes("distinct")) {
			try {
				// queryObjCount.groupby = queryObj.columns.toUpperCase().split("DISTINCT")[1].trim().split(" ");
				// queryObjCount.groupby = `DISTINCT ${queryObjCount.groupby}`;
				// queryObjCount.column = `DISTINCT ${queryObjCount.groupby}`;

				var column = queryObjCount.columns.split("DISTINCT")[1].trim().split(",")[0].split(" ");
				// queryObjCount.columns = `DISTINCT ${column}`;
				queryObjCount.column = `DISTINCT ${column}`;
				// queryObjCount.cols_count = `DISTINCT ${column}`;
			} catch (error) {}
		}
	}
	// if(queryObj.groupby_count && queryObj.groupby_count.length>0) {
	// 	queryObjCount.groupby = queryObj.groupby_count;
	// }

	return queryObjCount;
}

function prepareCountQuery(sqlQueryCount) {
    let query = sqlQueryCount;

    // Remove final LIMIT
    const limitPos = query.toUpperCase().lastIndexOf(" LIMIT ");
    if (limitPos !== -1) {
        query = query.substring(0, limitPos);
    }

    // Remove final ORDER BY
    const orderPos = query.toUpperCase().lastIndexOf(" ORDER BY ");
    if (orderPos !== -1) {
        query = query.substring(0, orderPos);
    }

    return `SELECT COUNT(*) AS count FROM (${query}) t`;
}

// filter / orderby / groupby / page / limit arrive from the request and end up in SQL text
function sanitizeQueryParams(ctx) {
	ctx.params.filter = QUERY.stripRawFilter(ctx.params.filter);

	["orderby", "groupby"].forEach(k => {
		if(ctx.params[k] == null || ctx.params[k] === "") return;
		if(typeof ctx.params[k] !== "string" || !/^[A-Za-z0-9_.,` ]+$/.test(ctx.params[k])) {
			throw new LogiksError(`Invalid ${k}`, 400, "INVALID_QUERY_PARAM");
		}
	});

	["page", "limit"].forEach(k => {
		if(ctx.params[k] == null || ctx.params[k] === "") return;
		const n = parseInt(ctx.params[k]);
		if(!Number.isFinite(n) || n < 0) throw new LogiksError(`Invalid ${k}`, 400, "INVALID_QUERY_PARAM");
		ctx.params[k] = n;
	});
}
