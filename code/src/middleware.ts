import { defineMiddleware } from "astro:middleware";

export const onRequest = defineMiddleware(async (context, next) => {
	const path = context.url.pathname;
	const isConnector =
		path === "/mcp" ||
		path.startsWith("/api/mcp-auth/") ||
		path.startsWith("/connect/");
	const isPrivate =
		isConnector ||
		path === "/admin" ||
		path.startsWith("/admin/") ||
		path.startsWith("/api/");
	if (!isPrivate) {
		return next();
	}

	context.cache.set(false);
	const response = await next();
	const headers = new Headers(response.headers);
	headers.set("cache-control", "no-store");
	if (isConnector) {
		headers.set("referrer-policy", "no-referrer");
		headers.set("content-security-policy", "frame-ancestors 'none'");
	}
	return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
});
