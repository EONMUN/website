import { env as workerEnv } from "cloudflare:workers";
import { getAllowedAdminEmails, type AuthEnv } from "../lib/auth";
import { eonmunAuth } from "./auth";

interface McpRuntimeEnv extends AuthEnv {
	MCP_AUTH?: D1Database;
}

export function mcpOrigin(request: Request) {
	const url = new URL(request.url);
	if (url.origin === "https://eonmun.com") return url.origin;
	if (
		import.meta.env.DEV &&
		url.protocol === "http:" &&
		["localhost", "127.0.0.1"].includes(url.hostname)
	) {
		return url.origin;
	}
	return null;
}

const mcpEnv = () => workerEnv as McpRuntimeEnv;

export const mcpAllowedEmails = () => getAllowedAdminEmails(mcpEnv());

export function provider(origin: string) {
	const env = mcpEnv();
	const googleClientId = env.GOOGLE_CLIENT_ID ?? env.AUTH_GOOGLE_ID;
	const googleClientSecret = env.GOOGLE_CLIENT_SECRET ?? env.AUTH_GOOGLE_SECRET;
	const allowedEmails = getAllowedAdminEmails(env);
	if (!env.AUTH_SECRET || !googleClientId || !googleClientSecret || !env.MCP_AUTH || allowedEmails.size === 0) {
		throw new Error("MCP sign-in is not configured.");
	}
	return eonmunAuth(
		origin,
		env.MCP_AUTH,
		env.AUTH_SECRET,
		{ clientId: googleClientId, clientSecret: googleClientSecret },
		allowedEmails,
	);
}
