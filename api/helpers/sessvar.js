//Session Variables Helper
//Temporary values which live only as long as the login session, usable in queries as #TMP_NAME#
//Stored in Redis (not in lgks_environment), so every node sees them
//
//  await SESSVAR.set(ctx, "branch", "BLR01");   // => #TMP_BRANCH#
//  await SESSVAR.get(ctx, "branch");
//
//These are set by server code only. Never expose set() to request params without a whitelist,
//and never trust a client supplied value for access control.

const KEY_PREFIX = "sessvars:";
const VAR_PREFIX = "TMP_";
const MAX_VARS = 50;
const MAX_VALUE_LENGTH = 1000;
const TRANSFER_GRACE = 60;//Seconds; matches the grace period of the old session record on token refresh

module.exports = {

    //Stores a string, number or boolean against the current session. Returns false if it could not be stored
    set: async function(ctx, name, value) {
        const sessionId = ctx?.meta?.sessionId;
        const varName = normalizeName(name);
        if(!sessionId || !varName) return false;

        //Objects and arrays are refused, as only plain strings are escaped when placed into a query
        if(!["string", "number", "boolean"].includes(typeof value)) return false;
        const varValue = String(value);
        if(varValue.length > MAX_VALUE_LENGTH) return false;

        const ttl = await sessionTTL(sessionId);
        if(!ttl) return false;

        const redis = _CACHE.getRedisInstance();
        const key = KEY_PREFIX + sessionId;

        if(!await redis.hexists(key, varName) && await redis.hlen(key) >= MAX_VARS) return false;

        await redis.multi().hset(key, varName, varValue).expire(key, ttl).exec();

        return true;
    },

    get: async function(ctx, name, defaultValue = null) {
        const sessionId = ctx?.meta?.sessionId;
        const varName = normalizeName(name);
        if(!sessionId || !varName) return defaultValue;

        const value = await _CACHE.getRedisInstance().hget(KEY_PREFIX + sessionId, varName);

        return value ?? defaultValue;
    },

    //All variables of the current session, as {TMP_NAME: value}
    getAll: async function(ctx) {
        return await fetchAll(ctx?.meta?.sessionId);
    },

    remove: async function(ctx, name) {
        const sessionId = ctx?.meta?.sessionId;
        const varName = normalizeName(name);
        if(!sessionId || !varName) return false;

        await _CACHE.getRedisInstance().hdel(KEY_PREFIX + sessionId, varName);

        return true;
    },

    clear: async function(ctx) {
        return await this.destroy(ctx?.meta?.sessionId);
    },

    //Session lifecycle - used when a session ends
    destroy: async function(sessionId) {
        if(!sessionId) return false;

        await _CACHE.getRedisInstance().del(KEY_PREFIX + sessionId);

        return true;
    },

    //Session lifecycle - carries the variables over when a session is replaced (token refresh)
    transfer: async function(oldSessionId, newSessionId) {
        if(!oldSessionId || !newSessionId) return false;

        const vars = await fetchAll(oldSessionId);
        if(Object.keys(vars).length <= 0) return false;

        const ttl = await sessionTTL(newSessionId);
        if(!ttl) return false;

        const redis = _CACHE.getRedisInstance();
        const newKey = KEY_PREFIX + newSessionId;

        await redis.multi().hset(newKey, vars).expire(newKey, ttl).exec();
        //Requests still in flight with the old access token keep working for a short while
        await redis.expire(KEY_PREFIX + oldSessionId, TRANSFER_GRACE);

        return true;
    },

    //Drops anything using the session variable prefix, so a request can never pose as a session variable
    stripKeys: function(obj) {
        if(!obj || typeof obj !== "object") return {};

        const isSessionKey = (v, k) => String(k).toUpperCase().startsWith(VAR_PREFIX);
        const clean = _.omitBy(obj, isSessionKey);
        //_replace() also looks inside .data for a key
        if(clean.data && typeof clean.data === "object") clean.data = _.omitBy(clean.data, isSessionKey);

        return clean;
    },

    //Returns a copy of metaInfo carrying the current values of its session variables
    apply: async function(metaInfo) {
        const cleanMeta = this.stripKeys(metaInfo);

        try {
            return Object.assign(cleanMeta, await fetchAll(metaInfo?.sessionId));
        } catch(e) {
            console.error("Session Variables could not be loaded", e.message);
            return cleanMeta;
        }
    }
}

//branch / tmp_branch => TMP_BRANCH ; false if the name cannot be used
function normalizeName(name) {
    let varName = String(name ?? "").trim().toUpperCase();
    if(!varName.startsWith(VAR_PREFIX)) varName = VAR_PREFIX + varName;

    return /^TMP_[A-Z0-9_:]{1,60}$/.test(varName) ? varName : false;
}

//Seconds left on the login session, false if there is no such session (logged out, expired, or never created)
async function sessionTTL(sessionId) {
    const ttl = await _CACHE.getRedisInstance().ttl(`user:${sessionId}`);

    return ttl > 0 ? ttl : false;
}

async function fetchAll(sessionId) {
    if(!sessionId) return {};

    return await _CACHE.getRedisInstance().hgetall(KEY_PREFIX + sessionId) || {};
}
