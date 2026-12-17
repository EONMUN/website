import type { APIRoute } from "astro";
import { getDb } from "../db";
import { CACHE_TAGS } from "../lib/cache";
import { getRuntimeEnv } from "../lib/runtime-env";
import { protectMcp } from "../mcp/auth";
import { eonmunMcpHandler, type PostChangeEvent } from "../mcp/posts";
import { mcpAllowedEmails, mcpOrigin, provider } from "../mcp/runtime";
import { createMediaService, createPostsService } from "../mcp/service";

export const MAX_MCP_BODY_BYTES = 16 * 1024 * 1024;

export async function enforceRequestBodyLimit(
	request: Request,
	maxBytes = MAX_MCP_BODY_BYTES,
): Promise<{ request: Request } | { error: Response }> {
	const contentLengthHeader = request.headers.get("content-length");
	if (contentLengthHeader !== null) {
		const contentLength = Number(contentLengthHeader);
		if (Number.isFinite(contentLength) && contentLength > maxBytes) {
			return {
				error: new Response("Request body exceeds the 16 MiB limit.", {
					status: 413,
				}),
			};
		}
	}
	if (!request.body || request.method === "GET" || request.method === "HEAD") {
		return { request };
	}

	const reader = request.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value) continue;
			total += value.byteLength;
			if (total > maxBytes) {
				await reader.cancel();
				return {
					error: new Response("Request body exceeds the 16 MiB limit.", {
						status: 413,
					}),
				};
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}

	const body = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		body.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return {
		request: new Request(request.url, {
			method: request.method,
			headers: request.headers,
			body,
		}),
	};
}

export function postCacheTagsForChange(event: PostChangeEvent): string[] {
	const tags = [
		CACHE_TAGS.posts,
		CACHE_TAGS.post(event.post.slug),
		CACHE_TAGS.sitemap,
	];
	if (event.previousSlug && event.previousSlug !== event.post.slug) {
		tags.push(CACHE_TAGS.post(event.previousSlug));
	}
	return tags;
}

export const ALL: APIRoute = async ({ request, cache }) => {
	const origin = mcpOrigin(request);
	if (!origin) return new Response(null, { status: 404 });
	const callerOrigin = request.headers.get("origin");
	if (callerOrigin && callerOrigin !== origin) {
		return new Response("Invalid Origin", { status: 403 });
	}
	const bounded = await enforceRequestBodyLimit(request);
	if ("error" in bounded) return bounded.error;

	return protectMcp(
		provider(origin),
		origin,
		mcpAllowedEmails(),
		async (authorizedRequest, grants) => {
			const runtimeEnv = getRuntimeEnv();
			const db = getDb(runtimeEnv);
			const services = {
				posts: createPostsService(db),
				media: createMediaService(runtimeEnv.R2_BUCKET),
			};
			return eonmunMcpHandler(services, grants, async (event) => {
				if (cache.enabled) {
					await cache.invalidate({
						tags: postCacheTagsForChange(event),
					});
				}
			}).fetch(authorizedRequest);
		},
	)(bounded.request);
};
