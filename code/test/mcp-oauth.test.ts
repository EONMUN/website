import { describe, expect, mock, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { betterAuth } from "better-auth";
import { testUtils } from "better-auth/plugins";
import {
	eonmunAuth,
	functionalScopes,
	issuerPath,
	protectMcp,
	scopes,
} from "../src/mcp/auth";

const mockWorkerEnv: Record<string, unknown> = {};
mock.module("cloudflare:workers", () => ({
	env: mockWorkerEnv,
	waitUntil: () => {},
}));
mock.module("astro:middleware", () => ({
	defineMiddleware: (fn: unknown) => fn,
}));

const OWNER_EMAIL = "ncrmro@gmail.com";
const ALLOWED_EMAILS = new Set([OWNER_EMAIL]);
const MIGRATION_SQL = readFileSync(
	new URL("../migrations/mcp-auth/0001_mcp_oauth.sql", import.meta.url),
	"utf8",
);

function createTestAuth(origin: string) {
	const db = new Database(":memory:");
	db.exec(MIGRATION_SQL);
	const options = eonmunAuth(
		origin,
		db,
		randomBytes(32).toString("hex"),
		{ clientId: "test-google-id", clientSecret: "test-google-secret" },
		ALLOWED_EMAILS,
	).options;
	const auth = betterAuth({
		...options,
		plugins: [...(options.plugins ?? []), testUtils()],
	});
	return { db, auth };
}

describe("EONMUN MCP OAuth 2.1", () => {
	test("unauthenticated /mcp returns 401 with WWW-Authenticate challenge pointing to protected resource metadata", async () => {
		const origin = "https://eonmun.com";
		const resource = origin + "/mcp";
		const { db, auth } = createTestAuth(origin);
		try {
			const protectedHandler = protectMcp(
				auth,
				origin,
				ALLOWED_EMAILS,
				async () => Response.json({ ok: true }),
			);
			const res = await protectedHandler(
				new Request(resource, { method: "POST" }),
			);
			expect(res.status).toBe(401);
			const challenge = res.headers.get("www-authenticate") ?? "";
			expect(challenge).toContain("Bearer");
			expect(challenge).toContain(
				`resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
			);
		} finally {
			db.close();
		}
	});

	test("registered client requires owner consent and PKCE for scoped tokens, and revoking consent denies access", async () => {
		const origin = "https://eonmun.com";
		const resource = origin + "/mcp";
		const issuer = origin + issuerPath;
		const { db, auth } = createTestAuth(origin);

		try {
			const call = (url: string | URL, init?: RequestInit) =>
				auth.handler(new Request(url, init));

			const prmRes = await call(
				origin + "/.well-known/oauth-protected-resource/mcp",
			);
			expect(prmRes.status).toBe(200);
			const metadata = (await prmRes.json()) as {
				resource: string;
				authorization_servers: string[];
				scopes_supported: string[];
			};
			expect(metadata.resource).toBe(resource);
			expect(metadata.authorization_servers).toContain(issuer);
			for (const s of functionalScopes) {
				expect(metadata.scopes_supported).toContain(s);
			}

			const discoveryRes = await call(
				origin + "/.well-known/oauth-authorization-server" + issuerPath,
			);
			expect(discoveryRes.status).toBe(200);
			const discovery = (await discoveryRes.json()) as {
				issuer: string;
				registration_endpoint: string;
				authorization_endpoint: string;
				token_endpoint: string;
				scopes_supported?: string[];
			};
			expect(discovery.issuer).toBe(issuer);
			for (const s of scopes) {
				expect(discovery.scopes_supported).toContain(s);
			}

			const redirect = "http://127.0.0.1:5555/callback";
			const jsonHeaders = { "Content-Type": "application/json" };
			const client = (await (
				await call(discovery.registration_endpoint, {
					method: "POST",
					headers: jsonHeaders,
					body: JSON.stringify({
						client_name: "EONMUN Writer",
						redirect_uris: [redirect],
						token_endpoint_auth_method: "none",
						grant_types: ["authorization_code", "refresh_token"],
					}),
				})
			).json()) as { client_id: string };
			expect(client.client_id).toBeTruthy();

			const verifier = randomBytes(32).toString("base64url");
			const authUrl = new URL(discovery.authorization_endpoint);
			authUrl.search = new URLSearchParams({
				client_id: client.client_id,
				redirect_uri: redirect,
				scope: "posts:read posts:edit posts:publish media:upload offline_access",
				resource,
				state: "eonmun-state",
				response_type: "code",
				code_challenge: createHash("sha256")
					.update(verifier)
					.digest("base64url"),
				code_challenge_method: "S256",
			}).toString();

			const redirectFrom = async (response: Response) => {
				const location = response.headers.get("location");
				if (location) return new URL(location, origin);
				const data = (await response.json()) as {
					url?: string;
					redirect_uri?: string;
				};
				expect(data.url || data.redirect_uri).toBeTruthy();
				return new URL((data.url || data.redirect_uri)!, origin);
			};

			// Unauthenticated browser redirects to /connect/login
			expect((await redirectFrom(await call(authUrl))).pathname).toBe(
				"/connect/login",
			);

			const ctx = await auth.$context;
			const user = await ctx.test.saveUser(
				ctx.test.createUser({ email: OWNER_EMAIL, emailVerified: true }),
			);
			const headers = await ctx.test.getAuthHeaders({ userId: user.id });

			async function decision(accept: boolean) {
				const consent = await redirectFrom(await call(authUrl, { headers }));
				expect(consent.pathname).toBe("/connect/consent");
				return redirectFrom(
					await call(issuer + "/oauth2/consent", {
						method: "POST",
						headers: {
							...jsonHeaders,
							cookie: headers.get("cookie") ?? "",
							origin,
						},
						body: JSON.stringify({
							accept,
							...(accept && { scope: "posts:read media:upload offline_access" }),
							oauth_query: consent.search.slice(1),
						}),
					}),
				);
			}

			// Denied consent returns access_denied
			expect((await decision(false)).searchParams.get("error")).toBe(
				"access_denied",
			);

			// Approved consent returns code with matching state
			const approved = await decision(true);
			expect(approved.searchParams.get("state")).toBe("eonmun-state");

			const exchangeToken = async (fields: Record<string, string>) =>
				(await (
					await call(discovery.token_endpoint, {
						method: "POST",
						body: new URLSearchParams({
							client_id: client.client_id,
							resource,
							...fields,
						}),
					})
				).json()) as { access_token: string; refresh_token?: string };

			const issued = await exchangeToken({
				grant_type: "authorization_code",
				code_verifier: verifier,
				redirect_uri: redirect,
				code: approved.searchParams.get("code")!,
			});
			expect(issued.access_token).toBeTruthy();
			expect(issued.refresh_token).toBeTruthy();

			const check = async (token: string, audienceOrigin = origin) => {
				const response = await protectMcp(
					auth,
					audienceOrigin,
					ALLOWED_EMAILS,
					async (_, grants) => Response.json([...grants]),
				)(
					new Request(audienceOrigin + "/mcp", {
						headers: { authorization: "Bearer " + token },
					}),
				);
				return response.ok ? new Set<string>(await response.json()) : null;
			};

			expect(await check(issued.access_token)).toEqual(
				new Set(["posts:read", "media:upload", "offline_access"]),
			);
			// Wrong audience origin rejected
			expect(await check(issued.access_token, "https://other.example")).toBeNull();

			// Refresh token yields new valid access token
			const refreshed = await exchangeToken({
				grant_type: "refresh_token",
				refresh_token: issued.refresh_token!,
			});
			expect((await check(refreshed.access_token))?.has("posts:read")).toBe(
				true,
			);
			expect((await check(refreshed.access_token))?.has("media:upload")).toBe(
				true,
			);

			// Removing consent immediately denies previously valid tokens
			db.exec('delete from "oauthConsent"');
			expect(await check(refreshed.access_token)).toBeNull();
		} finally {
			db.close();
		}
	});

	test("non-owner email is rejected by database hook", async () => {
		const origin = "https://eonmun.com";
		const { db, auth } = createTestAuth(origin);
		try {
			const ctx = await auth.$context;
			let failed = false;
			try {
				await ctx.test.saveUser(
					ctx.test.createUser({
						email: "stranger@example.com",
						name: "Stranger",
						emailVerified: true,
					}),
				);
			} catch {
				failed = true;
			}
			const found = await ctx.internalAdapter.findUserByEmail(
				"stranger@example.com",
			);
			expect(failed || found === null).toBe(true);
		} finally {
			db.close();
		}
	});
});

describe("EONMUN MCP worker-level route & middleware smoke tests", () => {
	test("exercises mcp.ts, .well-known, api/mcp-auth, and middleware.ts for discovery, 401 challenge, security headers, cross-origin consent, body size cap, and preview-host rejection", async () => {
		const db = new Database(":memory:");
		db.exec(MIGRATION_SQL);
		Object.assign(mockWorkerEnv, {
			AUTH_SECRET: randomBytes(32).toString("hex"),
			AUTH_GOOGLE_ID: "test-google-id",
			AUTH_GOOGLE_SECRET: "test-google-secret",
			ADMIN_EMAILS: OWNER_EMAIL,
			MCP_AUTH: db,
		});

		try {
			const [{ onRequest }, mcpRoute, prmRoute, asRoute, authRoute] =
				await Promise.all([
					import("../src/middleware"),
					import("../src/pages/mcp"),
					import("../src/pages/.well-known/oauth-protected-resource/[...path]"),
					import("../src/pages/.well-known/oauth-authorization-server/[...path]"),
					import("../src/pages/api/mcp-auth/[...path]"),
				]);

			const runThroughMiddleware = async (
				request: Request,
				handler: (ctx: Record<string, unknown>) => Promise<Response> | Response,
				params: Record<string, string> = {},
			) => {
				let cacheDisabled = false;
				const ctx = {
					request,
					url: new URL(request.url),
					params,
					cache: {
						enabled: true,
						set: (value: unknown) => {
							if (value === false) cacheDisabled = true;
						},
						invalidate: async () => {},
					},
				};
				const response = await (
					onRequest as unknown as (
						context: typeof ctx,
						next: () => Promise<Response>,
					) => Promise<Response>
				)(ctx, async () => await handler(ctx));
				return { response, cacheDisabled };
			};

			// 1. Discovery metadata via .well-known routes
			const prm = await runThroughMiddleware(
				new Request("https://eonmun.com/.well-known/oauth-protected-resource/mcp"),
				prmRoute.GET as unknown as (ctx: Record<string, unknown>) => Promise<Response>,
			);
			expect(prm.response.status).toBe(200);
			const prmJson = (await prm.response.json()) as {
				resource: string;
				authorization_servers: string[];
			};
			expect(prmJson.resource).toBe("https://eonmun.com/mcp");
			expect(prmJson.authorization_servers).toContain(
				"https://eonmun.com" + issuerPath,
			);

			const asMeta = await runThroughMiddleware(
				new Request("https://eonmun.com/.well-known/oauth-authorization-server"),
				asRoute.GET as unknown as (ctx: Record<string, unknown>) => Promise<Response>,
			);
			expect(asMeta.response.status).toBe(200);
			const asJson = (await asMeta.response.json()) as { issuer: string };
			expect(asJson.issuer).toBe("https://eonmun.com" + issuerPath);

			// 2. Unauthenticated /mcp returns 401 WWW-Authenticate + connector security headers
			const unauth = await runThroughMiddleware(
				new Request("https://eonmun.com/mcp", { method: "POST" }),
				mcpRoute.ALL as unknown as (ctx: Record<string, unknown>) => Promise<Response>,
			);
			expect(unauth.response.status).toBe(401);
			expect(unauth.cacheDisabled).toBe(true);
			expect(unauth.response.headers.get("www-authenticate")).toContain(
				'resource_metadata="https://eonmun.com/.well-known/oauth-protected-resource/mcp"',
			);
			expect(unauth.response.headers.get("cache-control")).toBe("no-store");
			expect(unauth.response.headers.get("referrer-policy")).toBe("no-referrer");
			expect(unauth.response.headers.get("content-security-policy")).toBe(
				"frame-ancestors 'none'",
			);

			// 3. Cross-origin /mcp request is rejected with 403
			const crossOriginMcp = await runThroughMiddleware(
				new Request("https://eonmun.com/mcp", {
					method: "POST",
					headers: { origin: "https://evil.example" },
				}),
				mcpRoute.ALL as unknown as (ctx: Record<string, unknown>) => Promise<Response>,
			);
			expect(crossOriginMcp.response.status).toBe(403);

			// 4. Cross-origin consent POST is rejected with 403 and carries security headers
			const crossOriginConsent = await runThroughMiddleware(
				new Request("https://eonmun.com/api/mcp-auth/oauth2/consent", {
					method: "POST",
					headers: {
						"content-type": "application/json",
						origin: "https://evil.example",
					},
					body: JSON.stringify({ accept: true, oauth_query: "client_id=test" }),
				}),
				authRoute.ALL as unknown as (ctx: Record<string, unknown>) => Promise<Response>,
				{ path: "oauth2/consent" },
			);
			expect(crossOriginConsent.response.status).toBe(403);
			expect(crossOriginConsent.response.headers.get("cache-control")).toBe("no-store");
			expect(crossOriginConsent.response.headers.get("referrer-policy")).toBe("no-referrer");
			expect(crossOriginConsent.response.headers.get("content-security-policy")).toBe(
				"frame-ancestors 'none'",
			);

			// 5. Oversized /mcp body (> 16 MiB) is rejected with 413 before JSON/auth parsing
			const oversizedHeader = await runThroughMiddleware(
				new Request("https://eonmun.com/mcp", {
					method: "POST",
					headers: { "content-length": String(mcpRoute.MAX_MCP_BODY_BYTES + 1) },
					body: "{}",
				}),
				mcpRoute.ALL as unknown as (ctx: Record<string, unknown>) => Promise<Response>,
			);
			expect(oversizedHeader.response.status).toBe(413);

			const streamedTooLarge = await mcpRoute.enforceRequestBodyLimit(
				new Request("https://eonmun.com/mcp", {
					method: "POST",
					body: new Uint8Array(64),
				}),
				32,
			);
			expect("error" in streamedTooLarge && streamedTooLarge.error.status).toBe(413);

			// 6. Preview hosts are rejected with 404 across /mcp, .well-known, and /api/mcp-auth
			const previewOrigin = "https://pr-151-eonmun-astro.example.workers.dev";
			const previewMcp = await runThroughMiddleware(
				new Request(`${previewOrigin}/mcp`, { method: "POST" }),
				mcpRoute.ALL as unknown as (ctx: Record<string, unknown>) => Promise<Response>,
			);
			expect(previewMcp.response.status).toBe(404);

			const previewPrm = await runThroughMiddleware(
				new Request(`${previewOrigin}/.well-known/oauth-protected-resource/mcp`),
				prmRoute.GET as unknown as (ctx: Record<string, unknown>) => Promise<Response>,
			);
			expect(previewPrm.response.status).toBe(404);

			const previewAuth = await runThroughMiddleware(
				new Request(`${previewOrigin}/api/mcp-auth/oauth2/consent`, { method: "POST" }),
				authRoute.ALL as unknown as (ctx: Record<string, unknown>) => Promise<Response>,
				{ path: "oauth2/consent" },
			);
			expect(previewAuth.response.status).toBe(404);
		} finally {
			db.close();
		}
	});
});
