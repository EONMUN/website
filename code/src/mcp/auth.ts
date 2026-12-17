import { betterAuth, type BetterAuthOptions } from "better-auth";
import { jwt } from "better-auth/plugins/jwt";
import { mcp, requireMcpAuth } from "@better-auth/mcp";

export const issuerPath = "/api/mcp-auth";
export const functionalScopes = [
	"posts:read",
	"posts:edit",
	"posts:publish",
	"media:upload",
] as const;
export const scopes = [...functionalScopes, "offline_access"];

export function eonmunAuth(
	origin: string,
	database: BetterAuthOptions["database"],
	secret: string,
	google: { clientId: string; clientSecret: string },
	allowedEmails: Set<string>,
) {
	const isAllowed = (email: string | null | undefined) =>
		typeof email === "string" && allowedEmails.has(email.toLowerCase());

	return betterAuth({
		appName: "EONMUN",
		baseURL: origin,
		basePath: issuerPath,
		database,
		secret,
		advanced: { cookiePrefix: "eonmun-mcp" },
		socialProviders: { google },
		databaseHooks: {
			user: {
				create: {
					before: async (user) =>
						user.emailVerified && isAllowed(user.email)
							? { data: user }
							: false,
				},
			},
		},
		plugins: [
			jwt({ disableSettingJwtHeader: true }),
			mcp({
				resource: origin + "/mcp",
				scopes,
				grantTypes: ["authorization_code", "refresh_token"],
				allowDynamicClientRegistration: true,
				allowUnauthenticatedClientRegistration: true,
				clientRegistrationDefaultApplicationType: "infer",
				clientRegistrationDefaultScopes: scopes,
				accessTokenExpiresIn: 900,
				loginPage: "/connect/login",
				consentPage: "/connect/consent",
			}),
		],
	});
}

export type EonmunAuth = ReturnType<typeof eonmunAuth>;

/** Verify the resource-bound access token, then recheck the owner's current grant. */
export function protectMcp(
	auth: Parameters<typeof requireMcpAuth>[0] & {
		$context: Promise<
			Pick<Awaited<EonmunAuth["$context"]>, "adapter" | "internalAdapter">
		>;
	},
	origin: string,
	allowedEmails: Set<string>,
	handle: (request: Request, scopes: Set<string>) => Promise<Response>,
) {
	return requireMcpAuth(
		auth,
		async (request, claims) => {
			const clientId = claims.azp;
			const denied = () =>
				new Response("No active owner grant.", { status: 403 });
			if (
				typeof claims.sub !== "string" ||
				typeof clientId !== "string" ||
				typeof claims.scope !== "string"
			) {
				return denied();
			}
			const { adapter, internalAdapter } = await auth.$context;
			const user = await internalAdapter.findUserById(claims.sub);
			if (!user?.emailVerified || !allowedEmails.has(user.email.toLowerCase())) {
				return denied();
			}
			const client = await adapter.findOne<{ disabled: boolean }>({
				model: "oauthClient",
				where: [{ field: "clientId", value: clientId }],
			});
			if (!client || client.disabled) return denied();
			const consent = await adapter.findOne<{ scopes: string[] }>({
				model: "oauthConsent",
				where: [
					{ field: "clientId", value: clientId },
					{ field: "userId", value: user.id },
				],
			});
			if (!consent) return denied();
			const granted = new Set(
				claims.scope
					.split(" ")
					.filter((scope) => consent.scopes.includes(scope)),
			);
			if (!functionalScopes.some((scope) => granted.has(scope))) {
				return denied();
			}
			return handle(request, granted);
		},
		{ resource: origin + "/mcp", challengeScopes: scopes },
	);
}
