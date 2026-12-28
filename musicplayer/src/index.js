import { json, corsHeaders } from "./http.js";
import dvdlist from "./dvdlist.json" with { type: "json" };

// ============================================================
// 通用工具
// ============================================================
async function callStorage(env, request, op, key, value) {
    const stub = env.MUSIC_PLAYER.get(env.MUSIC_PLAYER.idFromName("MusicPlayer"));
    const u = new URL("/api/do/kv", request.url);
    u.searchParams.set("op", op);
    u.searchParams.set("key", key);

    const init = { method: "POST" };
    if (value !== undefined) {
        init.body = JSON.stringify(value);
        init.headers = { "content-type": "application/json" };
    }

    const res = await stub.fetch(new Request(u, init));
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "storage error");
    return op === "get" ? data.v : data;
}

async function handleHello(url, request) {
    const name = url.searchParams.get("name") ?? "world";
    return json({ ok: true, message: `Hello, ${name}!` }, 200, request);
}

async function purgeExpiredTokens(env, request) {
    try {
        const stub = env.MUSIC_PLAYER.get(env.MUSIC_PLAYER.idFromName("MusicPlayer"));
        await stub.fetch(new Request(new URL("/api/do/purge-tokens", request.url), { method: "POST" }));
    } catch (e) {
        // 清理失败不影响主流程
    }
}

// ============================================================
// Durable Object
// ============================================================
export class MusicPlayer {
    constructor(state, env) {
        this.state = state;
        this.env = env;
    }

    _reply(request) {
        return (data, status = 200) => json(data, status, request);
    }

    async fetch(request) {
        const url = new URL(request.url);
        const path = url.pathname.replace(/\/+$/, "") || "/";
        const reply = this._reply(request);

        if (request.method === "OPTIONS") {
            return new Response(null, { status: 204, headers: corsHeaders(request) });
        }

        if (path === "/api/do/purge-tokens") {
            const last = (await this.state.storage.get("meta:last-purge")) || 0;
            const now = Date.now();
            if (now - last < 60 * 1000) {
                return Response.json({ ok: true, skipped: true });
            }
            await this.state.storage.put("meta:last-purge", now);

            const list = await this.state.storage.list({ prefix: "token:" });
            let removed = 0;
            for (const [key, val] of list) {
                if (val && typeof val.expires === "number" && now >= val.expires) {
                    await this.state.storage.delete(key);
                    removed++;
                }
            }
            return Response.json({ ok: true, removed });
        }

        if (path === "/api/do/buy-dvd") {
            const { name, dvdid, title, price } = await request.json();
            const key = `user:${name}`;
            const user = await this.state.storage.get(key);
            if (!user) {
                return Response.json({ ok: false, error: "user not found" }, { status: 404 });
            }
            if (!Array.isArray(user.music_dvds)) user.music_dvds = [];
            if (!Array.isArray(user.trade_history)) user.trade_history = [];
            if (user.music_dvds.some(d => d.id === dvdid)) {
                return Response.json({ ok: false, error: "already owned" }, { status: 409 });
            }
            if (user.balance < price) {
                return Response.json({ ok: false, error: "not enough balance" }, { status: 400 });
            }
            user.balance = Math.round((user.balance - price) * 1000) / 1000;
            user.music_dvds.push({ id: dvdid, title, purchased_at: Date.now() });
            user.trade_history.push({ type: "buy_dvd", dvdid, title, price, at: Date.now() });
            await this.state.storage.put(key, user);
            return Response.json({ ok: true, balance: user.balance });
        }

        if (path === "/api/do/kv") {
            const op = url.searchParams.get("op");
            const key = url.searchParams.get("key");

            if (op === "get") {
                return Response.json({ v: await this.state.storage.get(key) });
            }
            if (op === "put") {
                const body = await request.json();
                await this.state.storage.put(key, body);
                return Response.json({ ok: true });
            }
            if (op === "delete") {
                await this.state.storage.delete(key);
                return Response.json({ ok: true });
            }
            return Response.json({ ok: false, error: "bad op" }, { status: 400 });
        }

        try {
            switch (path) {
                case "/api/do/":
                    return handleHello(url, request);
                case "/api/do/hello":
                    return handleHello(url, request);
                case "/api/do/health":
                    return reply({ ok: true, now: Date.now() });
                default:
                    return reply({ ok: false, error: "not found", path }, 404);
            }
        } catch (err) {
            return reply({ ok: false, error: String(err?.message ?? err) }, 500);
        }
    }
}

// ============================================================
// Worker 入口
// ============================================================
export default {
    async fetch(request, env, ctx) {
        const url = new URL(request.url);
        const path = url.pathname.replace(/\/+$/, "") || "/";

        if (request.method === "OPTIONS") {
            return new Response(null, { status: 204, headers: corsHeaders(request) });
        }

        if (path.startsWith("/api/do/")) {
            return env.MUSIC_PLAYER.get(env.MUSIC_PLAYER.idFromName("MusicPlayer")).fetch(request);
        }

        if (path.startsWith("/api/")) {
            ctx.waitUntil(purgeExpiredTokens(env, request));
        }

        try {
            switch (path) {
                case "/api/":
                    return handleHello(url, request);
                case "/api/hello":
                    return handleHello(url, request);
                case "/api/health": {
                    const stub = env.MUSIC_PLAYER.get(env.MUSIC_PLAYER.idFromName("MusicPlayer"));
                    const doRes = await stub.fetch(new URL("/api/do/health", request.url));
                    const doData = await doRes.json();
                    return json({ ok: true, now: Date.now(), worker: true, do: doData.ok }, 200, request);
                }
                case "/api/register": {
                    const name = url.searchParams.get("name");
                    const password = url.searchParams.get("password");
                    if (!name || !password) {
                        return json({ ok: false, error: "missing fields" }, 400, request);
                    }
                    if (!/^[a-zA-Z0-9_]{3,32}$/.test(name)) {
                        return json({ ok: false, error: "invalid username" }, 400, request);
                    }
                    const existing = await callStorage(env, request, "get", `user:${name}`);
                    if (existing) {
                        return json({ ok: false, error: "user already exists" }, 409, request);
                    }
                    await callStorage(env, request, "put", `user:${name}`, {
                        password,
                        balance: 0.000,
                        trade_history: [],
                        music_dvds: [],
                        created_at: Date.now(),
                    });
                    return json({ ok: true }, 200, request);
                }
                case "/api/login": {
                    const name = url.searchParams.get("name");
                    const password = url.searchParams.get("password");
                    if (!name || !password) {
                        return json({ ok: false, error: "invalid name or password" }, 400, request);
                    }
                    const stored = await callStorage(env, request, "get", `user:${name}`);
                    if (!stored || stored.password !== password) {
                        return json({ ok: false, error: "invalid name or password" }, 400, request);
                    }
                    const token = crypto.randomUUID();
                    await callStorage(env, request, "put", `token:${token}`, { name, expires: Date.now() + 3600 * 1000 });
                    return json({ ok: true, token }, 200, request);
                }
                case "/api/me": {
                    const token = url.searchParams.get("token");
                    if (!token) {
                        return json({ ok: false, error: "missing token" }, 401, request);
                    }
                    const tokendata = await callStorage(env, request, "get", `token:${token}`);
                    if (!tokendata) {
                        return json({ ok: false, error: "invalid token" }, 401, request);
                    }
                    if (Date.now() > tokendata.expires) {
                        await callStorage(env, request, "delete", `token:${token}`);
                        return json({ ok: false, error: "token expired" }, 401, request);
                    }
                    const user = await callStorage(env, request, "get", `user:${tokendata.name}`);
                    if (!user) {
                        return json({ ok: false, error: "user not found" }, 404, request);
                    }
                    const { password, ...data } = user;
                    return json({ ok: true, data }, 200, request);
                }
                case "/api/logout": {
                    const token = url.searchParams.get("token");
                    if (!token) {
                        return json({ ok: false, error: "missing token" }, 401, request);
                    }
                    await callStorage(env, request, "delete", `token:${token}`);
                    return json({ ok: true }, 200, request);
                }
                case "/api/dvd/list":
                    return json({ ok: true, dvdlist: dvdlist.dvds }, 200, request);
                case "/api/dvd/buy": {
                    const token = url.searchParams.get("token");
                    if (!token) {
                        return json({ ok: false, error: "missing token" }, 401, request);
                    }
                    const tokendata = await callStorage(env, request, "get", `token:${token}`);
                    if (!tokendata) {
                        return json({ ok: false, error: "invalid token" }, 401, request);
                    }
                    if (Date.now() >= tokendata.expires) {
                        await callStorage(env, request, "delete", `token:${token}`);
                        return json({ ok: false, error: "token expired" }, 401, request);
                    }
                    const dvdid = url.searchParams.get("dvdid");
                    if (!dvdid) {
                        return json({ ok: false, error: "missing dvdid" }, 400, request);
                    }
                    const dvd = dvdlist.dvds.find(d => d["dvd-id"] === dvdid);
                    if (!dvd) {
                        return json({ ok: false, error: "invalid dvd id" }, 400, request);
                    }
                    const stub = env.MUSIC_PLAYER.get(env.MUSIC_PLAYER.idFromName("MusicPlayer"));
                    const res = await stub.fetch(new Request(new URL("/api/do/buy-dvd", request.url), {
                        method: "POST",
                        headers: { "content-type": "application/json" },
                        body: JSON.stringify({ name: tokendata.name, dvdid, title: dvd.title, price: dvd.price })
                    }));
                    const result = await res.json();
                    if (!result.ok) {
                        return json(result, res.status, request);
                    }
                    return json({
                        ok: true,
                        dvdid,
                        dvdtitle: dvd.title,
                        dvdprice: dvd.price,
                        dvdtracks: dvd.tracks,
                        balance: result.balance
                    }, 200, request);
                }
                default:
                    return json({ ok: false, error: "not found", path }, 404, request);
            }
        } catch (err) {
            return json({ ok: false, error: String(err?.message ?? err) }, 500, request);
        }
    }
};