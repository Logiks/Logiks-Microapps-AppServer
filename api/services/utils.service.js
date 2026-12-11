//Misc Utility Service Endpoints

module.exports = {
	name: "utils",

	actions: {
        // runPayload: {
        //     rest: {
        //         method: "POST",
        //         fullPath: "/api/run/:payloadId"
        //     },
        //     params: {
        //         cmd: "string",
        //         data: "object"
        //     },
        //     async handler(ctx) {
        //         const payloadID = ctx.params.payloadId;
        //         const payloadData = ctx.params.data || {};
        //         const cmd = ctx.params.cmd;
        //         const payloadParams = await _CACHE.fetchDataSync(payloadID, {});

        //         const results = await ctx.call(cmd, {...payloadData, ...payloadParams}, {meta: ctx.meta});
        //         return results;
        //     }
        // },
        getDOMRule: {
            rest: {
				method: "GET",
				fullPath: "/api/domrules/:ruleId"
			},
			async handler(ctx) {
                var data = await _DB.db_selectQ("appdb", "sys_domrules", "*", {
                        blocked: "false",
                        rulecode: ctx.params.ruleId,
                    },{});
                if(!data || !data?.results || data.results.length<=0) data = [];
                
                return {"status": "success", "data": data};
            }
        },
		runRule: {
            rest: {
				method: "POST",
				fullPath: "/api/rules/:ruleId"
			},
            params: {
                "fields": "object",
                // "addonFacts": "object",
            },
			async handler(ctx) {
                const results = await LOGIKSRULES.processRule(ctx.meta.user.guid, ctx.params.ruleId, ctx.params.fields, ctx.params.addonFacts);
                return results;
            }
        },
        // runAPI: {
        //     rest: {
		// 		method: "POST",
		// 		fullPath: "/api/api/:apiCode"
		// 	},
        //     params: {
        //         // "query": "object",
        //         // "body": "object",
        //     },
		// 	async handler(ctx) {
        //         const results = await APIBOX.runAPI(ctx.params.apiCode, {
        //             query: ctx.params.query || {},
        //             body: ctx.params.body || {}
        //         }, ctx);
        //         return results;
        //     }
        // },
        runValidation: {
            rest: {
				method: "POST",
				fullPath: "/api/validate/:ruleId"
			},
            params: {
                "fields": "object"
            },
			async handler(ctx) {
                const results = await VALIDATIONS.processRule(ctx.params.ruleId, ctx.params.fields);
                return results;
            }
        },
        logActivity: {
            rest: {
				method: "POST",
				fullPath: "/api/log"
			},
            params: {
                "logId": "string",
                // "type": "string",//local, db
                // "group": "string",
                "payload": "object"
            },
			async handler(ctx) {
                if(!ctx.params.type || ["local", "db"].indexOf(ctx.params.type)<0)  ctx.params.type = "db";
                if(!ctx.params.level)  ctx.params.level = "info";

                const logID = ctx.params.logId;//"activities"
                const appID = ctx.meta.appInfo.appid;
                const guid = ctx.meta.user.tenantId;
                
                //The log entry carries the tenant and app of the caller, never values sent by the client
                if(ctx.params.payload && typeof ctx.params.payload == "object" && !Array.isArray(ctx.params.payload)) {
                    ctx.params.payload.guid = guid;
                    ctx.params.payload.appid = appID;
                }
                
                //activities, analytics, errors

                if(ctx.params.type=="db")
                    _DBLOGGER._log(`frontend_${logID}`, ctx.params.payload, ctx);
                else
                    LOGGER.log(ctx.params.payload, `frontend_${logID}`, ctx.params.level);
            }
        },
        ctrlcenterGet: {
            rest: {
				method: "GET",
				// fullPath: "/api/ctrlcenter/:module/:ctrlId?"
                fullPath: "/api/ctrlcenter/:module{/:ctrlId}"
			},
			async handler(ctx) {
                if(ctx.params.ctrlId) {
                    var data = CTRLCENTER.getControl(ctx.params.ctrlId, "frontend", ctx.params.module || false, ctx.meta.user.guid);
                
                    return {"status": "success", "module": ctx.params.module, "controls": data};
                } else {
                    var data = CTRLCENTER.listControls("frontend", ctx.params.module || false, ctx.meta.user.guid);
                
                    return {"status": "success", "module": ctx.params.module, "controls": data};
                }
            }
        },
        listCacheKey: {
            rest: {
				method: "GET",
				fullPath: "/api/cacheMap"
			},
            async handler(ctx) {
                return {"status": "success", "data": await _CACHE.listCacheKeys()};
            }
        },
        clearCache: {
            rest: {
				method: "GET",
				// fullPath: "/api/cacheMap/clear/:cacheId?"
                fullPath: "/api/cacheMap/clear{/:cacheId}"
			},
            async handler(ctx) {
                _CACHE.deleteCacheMap(ctx.params.cacheId);
                return {"status": "success"};
            }
        }
    },
    events: {
        async "messaging.dispatch"(ctx) {
            const payload = ctx.params;
            if(!payload.channel) payload.channel = "email";
            return await MESSAGING.sendMessageByEvent(payload.channel, payload);
        },
        async "messaging.vendor_added"(ctx) {
            const payload = ctx.params;
            MESSAGING.loadDrivers();
        },
        async "queue.created"(ctx) {
            QUEUE.registerQueue(ctx.params)
        }
    }
}