import { json, corsHeaders } from "./http.js";

// ============================================================
// Durable Object
// ============================================================
export class MusicPlayer {
    constructor(state, env) {
        this.state = state;
        this.env = env;
    }

    // 绑定当前请求，让 reply 自动带 CORS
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

        try {
            switch (path) {
                case "/api/do/":
					return handleHello(url, request);
                case "/api/do/hello":
					return handleHello();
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
    async fetch(request, env) {
        const url = new URL(request.url);
        const path = url.pathname;

        // 预检
        if (request.method === "OPTIONS") {
            return new Response(null, { status: 204, headers: corsHeaders(request) });
        }
		if (path.startsWith("/api/do/")) {
			return env.MUSIC_PLAYER.get(env.MUSIC_PLAYER.idFromName("MusicPlayer")).fetch(request);
		}
        try {
			switch (path) {
				case "/api/":
					return handleHello(url, request);
				case "/api/hello":
					return handleHello(url, request);
				case "/api/health": {
					return json({
						ok: true,
						now: Date.now(),
						worker: true,
						do: (await env.MUSIC_PLAYER.get(env.MUSIC_PLAYER.idFromName("MusicPlayer")).fetch(new URL("/api/do/health", request.url))).ok
					}, 200, request);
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
					const existing = await this.state.storage.get(`user:${name}`);
					if (existing) {
						return json({ ok: false, error: "user already exists" }, 409, request);
					}
					await this.state.storage.put(`user:${name}`, { password, balance: 0.000 });
					return json({ ok: true }, 200, request);
				}
				case "/api/login": {
					const name = url.searchParams.get("name");
					const password = url.searchParams.get("password");
					const stored = await this.state.storage.get(`user:${name}`);
					if (!name || !password || !stored || stored !== password) {
						return json({ ok: false, error: "invalid name or password" }, 400, request);
					}
					const token = crypto.randomUUID();
					await this.state.storage.put(`token:${token}`, { name, expires: Date.now() + 3600 * 1000 });
					return json({ ok: true, token }, 200, request);
				}
				case "/api/me": {
					const token = url.searchParams.get("token");
					if (!token) {
						return json({ ok: false, error: "missing token" }, 401, request);
					}
					const user = await handleUser(token);
					const tokendata = await this.state.storage.get(`token:${token}`);
					if (!user) {
						return json({ ok: false, error: "invalid token" }, 401, request);
					}
					if (Date.now() > tokendata.expires) {
						await this.state.storage.delete(`token:${token}`);
						return json({ ok: false, error: "token expired" }, 401, request);
					}
					return json({ ok: true, data: user }, 200, request);
				}
				default:
					return json({ ok: false, error: "not found", path }, 404, request);
			}
        } catch (err) {
            return json({ ok: false, error: String(err?.message ?? err) }, 500, request);
        }
    },
	async handleUser(token) {
		return await this.state.storage.get(`user:${this.state.storage.get(`token:${token}`).name}`);
	}
};
async function apiHello(url, request) {
	const name = url.searchParams.get("name") ?? "world";
	return json({ ok: true, message: `Hello, ${name}!` }, 200, request);
}