import { describe, expect, test } from "bun:test";
import { createClient } from "@libsql/client";
import { drizzle } from "drizzle-orm/libsql";
import * as schema from "../src/db/schema";
import type { Database } from "../src/db";
import { CACHE_TAGS } from "../src/lib/cache";
import { MAX_IMAGE_BYTES, R2_PUBLIC_ORIGIN } from "../src/lib/media";
import {
	getPublishedPostDetailBySlug,
	getPublishedPostEntries,
	type PostEntry,
} from "../src/lib/post-content";
import { getSitemapEntries } from "../src/lib/sitemap";
import { eonmunMcpHandler, type PostChangeEvent } from "../src/mcp/posts";
import {
	createMediaService,
	createPostsService,
	decodeBase64,
	MAX_RAW_BASE64_LENGTH,
	PostConflictError,
} from "../src/mcp/service";
import { createCatalogSchema } from "./schema-fixture";

async function createInMemoryDb(): Promise<{ db: Database; close: () => void }> {
	const client = createClient({ url: ":memory:" });
	await createCatalogSchema(client);
	await client.executeMultiple(`
		CREATE TABLE posts (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			title TEXT NOT NULL,
			slug TEXT NOT NULL UNIQUE,
			body TEXT NOT NULL DEFAULT '',
			excerpt TEXT,
			post_type TEXT NOT NULL DEFAULT 'general',
			cover_image_url TEXT,
			published_at INTEGER,
			scheduled_at INTEGER,
			locale TEXT NOT NULL DEFAULT 'en',
			version INTEGER NOT NULL DEFAULT 1,
			created_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL
		);
		CREATE TABLE posts_to_artworks (
			post_id INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
			artwork_id INTEGER NOT NULL REFERENCES artworks(id) ON DELETE CASCADE,
			created_at INTEGER NOT NULL,
			PRIMARY KEY (post_id, artwork_id)
		);
		CREATE TABLE posts_to_collections (
			post_id INTEGER PRIMARY KEY REFERENCES posts(id) ON DELETE CASCADE,
			collection_id INTEGER NOT NULL REFERENCES collections(id) ON DELETE CASCADE,
			created_at INTEGER NOT NULL
		);
	`);
	const db = drizzle(client, { schema }) as unknown as Database;
	return { db, close: () => client.close() };
}

async function rpc(
	server: ReturnType<typeof eonmunMcpHandler>,
	method: string,
	params: Record<string, unknown>,
) {
	const res = await server.fetch(
		new Request("https://eonmun.com/mcp", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Accept: "application/json, text/event-stream",
				"mcp-protocol-version": "2025-06-18",
			},
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
		}),
	);
	expect(res.status).toBe(200);
	const body = await res.text();
	const jsonLine = body.startsWith("{")
		? body
		: body
				.split("\n")
				.find((line) => line.startsWith("data:"))!
				.slice(5);
	return JSON.parse(jsonLine) as {
		result?: {
			tools?: { name: string }[];
			content?: { type: string; text: string }[];
			isError?: boolean;
		};
		error?: { code: number; message: string };
	};
}

function parseToolJson<T>(reply: Awaited<ReturnType<typeof rpc>>): T {
	expect(reply.error).toBeUndefined();
	expect(reply.result?.isError).not.toBe(true);
	const raw = reply.result?.content?.[0]?.text;
	expect(raw).toBeTruthy();
	return JSON.parse(raw!) as T;
}

function buildJpegWithExifAndGps(): Uint8Array {
	const gpsPayload = new TextEncoder().encode("Exif\0\0GPS_LAT_30_2672_LON_-97_7431");
	const app1Len = gpsPayload.byteLength + 2;
	const app1 = new Uint8Array(2 + app1Len);
	app1[0] = 0xff;
	app1[1] = 0xe1;
	app1[2] = (app1Len >> 8) & 0xff;
	app1[3] = app1Len & 0xff;
	app1.set(gpsPayload, 4);

	const xmpPayload = new TextEncoder().encode("http://ns.adobe.com/xap/1.0/\0<xmp>secret</xmp>");
	const xmpLen = xmpPayload.byteLength + 2;
	const xmp = new Uint8Array(2 + xmpLen);
	xmp[0] = 0xff;
	xmp[1] = 0xe1;
	xmp[2] = (xmpLen >> 8) & 0xff;
	xmp[3] = xmpLen & 0xff;
	xmp.set(xmpPayload, 4);

	const soi = new Uint8Array([0xff, 0xd8]);
	const sosAndEoi = new Uint8Array([0xff, 0xda, 0x00, 0x02, 0x11, 0x22, 0xff, 0xd9]);

	const out = new Uint8Array(soi.length + app1.length + xmp.length + sosAndEoi.length);
	let offset = 0;
	for (const part of [soi, app1, xmp, sosAndEoi]) {
		out.set(part, offset);
		offset += part.length;
	}
	return out;
}

function toBase64(bytes: Uint8Array): string {
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary);
}

describe("EONMUN MCP Tools & Scope Enforcement", () => {
	test("scope enforcement only exposes tools for granted scopes and rejects ungranted tool calls", async () => {
		const { db, close } = await createInMemoryDb();
		try {
			const services = {
				posts: createPostsService(db),
				media: createMediaService(undefined),
			};

			// posts:read only
			const readOnly = eonmunMcpHandler(services, new Set(["posts:read"]));
			const readTools = await rpc(readOnly, "tools/list", {});
			expect(
				readTools.result?.tools?.map((t) => t.name).sort(),
			).toEqual(["list_posts", "read_post"]);

			const refusedPublish = await rpc(readOnly, "tools/call", {
				name: "publish_post",
				arguments: { id: 1, published: true },
			});
			expect(Boolean(refusedPublish.error || refusedPublish.result?.isError)).toBe(
				true,
			);

			const refusedUpload = await rpc(readOnly, "tools/call", {
				name: "upload_image",
				arguments: {
					data: "AAAA",
					filename: "a.jpg",
					contentType: "image/jpeg",
				},
			});
			expect(Boolean(refusedUpload.error || refusedUpload.result?.isError)).toBe(
				true,
			);

			// media:upload only
			const mediaOnly = eonmunMcpHandler(services, new Set(["media:upload"]));
			const mediaTools = await rpc(mediaOnly, "tools/list", {});
			expect(mediaTools.result?.tools?.map((t) => t.name)).toEqual([
				"upload_image",
			]);

			// all scopes
			const full = eonmunMcpHandler(
				services,
				new Set(["posts:read", "posts:edit", "posts:publish", "media:upload"]),
			);
			const allTools = await rpc(full, "tools/list", {});
			expect(allTools.result?.tools?.map((t) => t.name).sort()).toEqual([
				"create_post",
				"edit_post",
				"list_posts",
				"publish_post",
				"read_post",
				"upload_image",
			]);
		} finally {
			close();
		}
	});

	test("create_post, list_posts, read_post, edit_post with conflict detection, and publish_post", async () => {
		const { db, close } = await createInMemoryDb();
		try {
			const cacheEvents: PostChangeEvent[] = [];
			const services = {
				posts: createPostsService(db),
				media: createMediaService(undefined),
			};
			const server = eonmunMcpHandler(
				services,
				new Set(["posts:read", "posts:edit", "posts:publish"]),
				async (event) => {
					cacheEvents.push(event);
				},
			);

			const call = (name: string, args: Record<string, unknown>) =>
				rpc(server, "tools/call", { name, arguments: args });

			// Create a draft post
			const created = parseToolJson<{
				id: number;
				title: string;
				slug: string;
				body: string;
				status: string;
				postType: string;
				revision: string;
			}>(
				await call("create_post", {
					title: "Studio Notes: Indigo Ink",
					body: "# First draft\n\nTesting pigment.",
					excerpt: "Notes from the studio",
					postType: "behind_the_scenes",
				}),
			);
			expect(created.slug).toBe("studio-notes-indigo-ink");
			expect(created.status).toBe("draft");
			expect(created.postType).toBe("behind_the_scenes");
			expect(created.revision).toMatch(/^[a-f0-9]{64}$/);

			// list_posts includes the draft
			const listed = parseToolJson<{ id: number; status: string }[]>(
				await call("list_posts", {}),
			);
			expect(listed.length).toBe(1);
			expect(listed[0].id).toBe(created.id);
			expect(listed[0].status).toBe("draft");

			// list_posts with status=published returns empty
			const publishedOnly = parseToolJson<unknown[]>(
				await call("list_posts", { status: "published" }),
			);
			expect(publishedOnly.length).toBe(0);

			// read_post by slug returns full body & revision
			const read = parseToolJson<{
				id: number;
				body: string;
				revision: string;
			}>(await call("read_post", { slug: created.slug }));
			expect(read.id).toBe(created.id);
			expect(read.body).toBe("# First draft\n\nTesting pigment.");
			expect(read.revision).toBe(created.revision);

			// edit_post with stale/wrong revision fails safely
			const conflict = await call("edit_post", {
				id: created.id,
				expectedRevision: "0".repeat(64),
				body: "Should fail",
			});
			expect(conflict.result?.isError).toBe(true);

			// edit_post with exact revision succeeds and preserves omitted fields
			const edited = parseToolJson<{
				id: number;
				title: string;
				body: string;
				excerpt: string | null;
				postType: string;
				revision: string;
			}>(
				await call("edit_post", {
					id: created.id,
					expectedRevision: read.revision,
					body: "# Revised draft\n\nUpdated pigment notes.",
				}),
			);
			expect(edited.title).toBe("Studio Notes: Indigo Ink");
			expect(edited.excerpt).toBe("Notes from the studio");
			expect(edited.postType).toBe("behind_the_scenes");
			expect(edited.body).toBe("# Revised draft\n\nUpdated pigment notes.");
			expect(edited.revision).not.toBe(read.revision);

			// Re-using the old revision now fails
			const staleRetry = await call("edit_post", {
				id: created.id,
				expectedRevision: read.revision,
				title: "Stale overwrite",
			});
			expect(staleRetry.result?.isError).toBe(true);

			// publish_post publishes the draft and triggers cache refresh
			const published = parseToolJson<{
				id: number;
				status: string;
				publishedAt: string | null;
				revision: string;
			}>(
				await call("publish_post", {
					id: created.id,
					published: true,
					expectedRevision: edited.revision,
				}),
			);
			expect(published.status).toBe("published");
			expect(published.publishedAt).toBeTruthy();
			// 1 from edit_post + 1 from publish_post
			expect(cacheEvents.length).toBe(2);
			expect(cacheEvents[1].post.slug).toBe(created.slug);

			// publish_post with published: false unpublishes
			const unpublished = parseToolJson<{
				status: string;
				publishedAt: string | null;
			}>(
				await call("publish_post", {
					slug: created.slug,
					published: false,
				}),
			);
			expect(unpublished.status).toBe("draft");
			expect(unpublished.publishedAt).toBeNull();
			expect(cacheEvents.length).toBe(3);
			expect(cacheEvents[2].post.slug).toBe(created.slug);
		} finally {
			close();
		}
	});

	test("upload_image strips EXIF/GPS/XMP before R2 put and rejects invalid magic bytes", async () => {
		const { db, close } = await createInMemoryDb();
		try {
			const stored = new Map<
				string,
				{ bytes: Uint8Array; contentType?: string }
			>();
			const fakeBucket = {
				async put(
					key: string,
					value: Uint8Array,
					options?: { httpMetadata?: { contentType?: string } },
				) {
					stored.set(key, {
						bytes: new Uint8Array(value),
						contentType: options?.httpMetadata?.contentType,
					});
					return { key };
				},
			} as unknown as R2Bucket;

			const server = eonmunMcpHandler(
				{
					posts: createPostsService(db),
					media: createMediaService(fakeBucket),
				},
				new Set(["media:upload"]),
			);

			const dirtyJpeg = buildJpegWithExifAndGps();
			const dirtyText = new TextDecoder("latin1").decode(dirtyJpeg);
			expect(dirtyText).toContain("GPS_LAT_30_2672");
			expect(dirtyText).toContain("<xmp>secret</xmp>");

			const uploaded = parseToolJson<{
				key: string;
				url: string;
				contentType: string;
				sizeBytes: number;
			}>(
				await rpc(server, "tools/call", {
					name: "upload_image",
					arguments: {
						data: toBase64(dirtyJpeg),
						filename: "studio.jpg",
						contentType: "image/jpeg",
						folder: "post-media",
					},
				}),
			);

			expect(uploaded.key).toMatch(/^post-media\/[0-9a-f-]+\.jpg$/);
			expect(uploaded.url).toBe(`${R2_PUBLIC_ORIGIN}/${uploaded.key}`);
			expect(uploaded.contentType).toBe("image/jpeg");
			expect(uploaded.sizeBytes).toBeLessThan(dirtyJpeg.byteLength);

			const written = stored.get(uploaded.key);
			expect(written).toBeDefined();
			expect(written!.contentType).toBe("image/jpeg");
			expect(written!.bytes.byteLength).toBe(uploaded.sizeBytes);
			const writtenText = new TextDecoder("latin1").decode(written!.bytes);
			expect(writtenText).not.toContain("GPS_LAT_30_2672");
			expect(writtenText).not.toContain("<xmp>secret</xmp>");
			// Still a valid JPEG SOI + EOI
			expect(written!.bytes[0]).toBe(0xff);
			expect(written!.bytes[1]).toBe(0xd8);
			expect(written!.bytes[written!.bytes.length - 2]).toBe(0xff);
			expect(written!.bytes[written!.bytes.length - 1]).toBe(0xd9);

			// Invalid magic bytes (plain text claiming to be image/jpeg) must be rejected before R2 put
			const beforeCount = stored.size;
			const rejected = await rpc(server, "tools/call", {
				name: "upload_image",
				arguments: {
					data: btoa("not actually a jpeg file"),
					filename: "fake.jpg",
					contentType: "image/jpeg",
				},
			});
			expect(rejected.result?.isError).toBe(true);
			expect(stored.size).toBe(beforeCount);

			// GIF and AVIF are rejected by MCP upload_image (only JPEG/PNG/WebP allowed)
			const rejectedGif = await rpc(server, "tools/call", {
				name: "upload_image",
				arguments: {
					data: btoa("GIF89a\x01\x00\x01\x00"),
					filename: "anim.gif",
					contentType: "image/gif",
				},
			});
			expect(Boolean(rejectedGif.error || rejectedGif.result?.isError)).toBe(true);
			expect(stored.size).toBe(beforeCount);
		} finally {
			close();
		}
	});

	test("public listing, detail, and sitemap reflect publish, edit, and unpublish of Turso posts merged with static Markdown posts", async () => {
		const { db, close } = await createInMemoryDb();
		try {
			const postsService = createPostsService(db);
			const staticPosts: PostEntry[] = [
				{
					source: "turso",
					id: "static-only-post",
					body: "Static markdown body",
					data: {
						title: "Static Only Post",
						excerpt: "From content collection",
						postType: "general",
						coverImageUrl: null,
						publishedAt: "2026-01-01T00:00:00.000Z",
						scheduledAt: null,
						createdAt: "2026-01-01T00:00:00.000Z",
						updatedAt: "2026-01-01T00:00:00.000Z",
						locale: "en",
						artworkSlugs: [],
						collectionSlugs: [],
					},
				},
				{
					source: "turso",
					id: "shared-slug",
					body: "Static version",
					data: {
						title: "Static Shared Title",
						excerpt: null,
						postType: "general",
						coverImageUrl: null,
						publishedAt: "2026-01-02T00:00:00.000Z",
						scheduledAt: null,
						createdAt: "2026-01-02T00:00:00.000Z",
						updatedAt: "2026-01-02T00:00:00.000Z",
						locale: "en",
						artworkSlugs: [],
						collectionSlugs: [],
					},
				},
			];

			// 1. Draft created in Turso is NOT public yet
			const draft = await postsService.createPost({
				title: "Live Turso Post",
				slug: "live-turso-post",
				body: "# Hello\n\nFrom Turso.",
				excerpt: "Turso excerpt",
				postType: "announcement",
			});
			const listBefore = await getPublishedPostEntries(undefined, { db, staticPosts });
			expect(listBefore.map((p) => p.id)).toEqual(["shared-slug", "static-only-post"]);
			expect(await getPublishedPostDetailBySlug("live-turso-post", { db, staticPosts })).toBeNull();

			// 2. Publish -> appears in listing, detail, and sitemap
			const published = await postsService.publishPost({ id: draft.id, published: true });
			const listAfterPublish = await getPublishedPostEntries(undefined, { db, staticPosts });
			expect(listAfterPublish.map((p) => p.id)).toContain("live-turso-post");
			expect(listAfterPublish.map((p) => p.id)).toContain("static-only-post");

			const detail = await getPublishedPostDetailBySlug("live-turso-post", { db, staticPosts });
			expect(detail?.post.data.title).toBe("Live Turso Post");
			expect(detail?.post.source).toBe("turso");

			const sitemapAfterPublish = await getSitemapEntries(new URL("https://eonmun.com"), { db, staticPosts });
			expect(sitemapAfterPublish.map((e) => e.loc)).toContain("https://eonmun.com/posts/live-turso-post");
			expect(sitemapAfterPublish.map((e) => e.loc)).toContain("https://eonmun.com/posts/static-only-post");

			// 3. Edit -> updated title/body immediately reflected on detail & listing
			const edited = await postsService.editPost({
				id: draft.id,
				expectedRevision: published.revision,
				title: "Live Turso Post (Edited)",
				body: "# Updated\n\nNew content.",
			});
			const detailAfterEdit = await getPublishedPostDetailBySlug("live-turso-post", { db, staticPosts });
			expect(detailAfterEdit?.post.data.title).toBe("Live Turso Post (Edited)");
			expect(detailAfterEdit?.post.source === "turso" && detailAfterEdit.post.body).toBe("# Updated\n\nNew content.");

			// 4. Turso row overrides matching static slug (even when unpublished/draft)
			const overrideDraft = await postsService.createPost({
				title: "Turso Override",
				slug: "shared-slug",
				body: "Turso body",
			});
			const listWithDraftOverride = await getPublishedPostEntries(undefined, { db, staticPosts });
			expect(listWithDraftOverride.map((p) => p.id)).not.toContain("shared-slug");
			await postsService.publishPost({ id: overrideDraft.id, published: true });
			const detailOverride = await getPublishedPostDetailBySlug("shared-slug", { db, staticPosts });
			expect(detailOverride?.post.data.title).toBe("Turso Override");

			// 5. Unpublish -> disappears from listing, detail, and sitemap
			await postsService.publishPost({
				id: draft.id,
				published: false,
				expectedRevision: edited.revision,
			});
			const listAfterUnpublish = await getPublishedPostEntries(undefined, { db, staticPosts });
			expect(listAfterUnpublish.map((p) => p.id)).not.toContain("live-turso-post");
			expect(await getPublishedPostDetailBySlug("live-turso-post", { db, staticPosts })).toBeNull();
			const sitemapAfterUnpublish = await getSitemapEntries(new URL("https://eonmun.com"), { db, staticPosts });
			expect(sitemapAfterUnpublish.map((e) => e.loc)).not.toContain("https://eonmun.com/posts/live-turso-post");
		} finally {
			close();
		}
	});

	test("scheduledAt requires posts:publish scope on create_post and edit_post", async () => {
		const { db, close } = await createInMemoryDb();
		try {
			const services = {
				posts: createPostsService(db),
				media: createMediaService(undefined),
			};
			const editOnly = eonmunMcpHandler(services, new Set(["posts:read", "posts:edit"]));

			// create_post with scheduledAt rejected without posts:publish
			const createScheduled = await rpc(editOnly, "tools/call", {
				name: "create_post",
				arguments: {
					title: "Scheduled Post",
					body: "Hello",
					scheduledAt: "2026-12-20T00:00:00.000Z",
				},
			});
			expect(createScheduled.result?.isError).toBe(true);

			// create_post without scheduledAt succeeds
			const created = parseToolJson<{ id: number; revision: string }>(
				await rpc(editOnly, "tools/call", {
					name: "create_post",
					arguments: { title: "Draft Post", body: "Hello" },
				}),
			);

			// edit_post setting scheduledAt rejected without posts:publish
			const editScheduled = await rpc(editOnly, "tools/call", {
				name: "edit_post",
				arguments: {
					id: created.id,
					expectedRevision: created.revision,
					scheduledAt: "2026-12-20T00:00:00.000Z",
				},
			});
			expect(editScheduled.result?.isError).toBe(true);

			// With posts:publish, setting scheduledAt succeeds
			const withPublish = eonmunMcpHandler(
				services,
				new Set(["posts:read", "posts:edit", "posts:publish"]),
			);
			const allowed = parseToolJson<{ scheduledAt: string | null }>(
				await rpc(withPublish, "tools/call", {
					name: "edit_post",
					arguments: {
						id: created.id,
						expectedRevision: created.revision,
						scheduledAt: "2026-12-20T00:00:00.000Z",
					},
				}),
			);
			expect(allowed.scheduledAt).toBe("2026-12-20T00:00:00.000Z");
		} finally {
			close();
		}
	});

	test("atomic version column rejects concurrent writes against the same revision", async () => {
		const { db, close } = await createInMemoryDb();
		try {
			const postsService = createPostsService(db);
			const created = await postsService.createPost({
				title: "Concurrent Post",
				body: "Initial body",
			});
			expect(created.version).toBe(1);

			// Two concurrent editPost calls against the exact same revision
			const results = await Promise.allSettled([
				postsService.editPost({
					id: created.id,
					expectedRevision: created.revision,
					body: "Writer A",
				}),
				postsService.editPost({
					id: created.id,
					expectedRevision: created.revision,
					body: "Writer B",
				}),
			]);
			const fulfilled = results.filter((r) => r.status === "fulfilled");
			const rejected = results.filter((r) => r.status === "rejected");
			expect(fulfilled.length).toBe(1);
			expect(rejected.length).toBe(1);
			expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(PostConflictError);

			const winner = (fulfilled[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof postsService.editPost>>>).value;
			expect(winner.version).toBe(2);

			// Concurrent publishPost and editPost against version 2
			const race = await Promise.allSettled([
				postsService.publishPost({
					id: created.id,
					published: true,
					expectedRevision: winner.revision,
				}),
				postsService.editPost({
					id: created.id,
					expectedRevision: winner.revision,
					title: "Concurrent Rename",
				}),
			]);
			expect(race.filter((r) => r.status === "fulfilled").length).toBe(1);
			expect(race.filter((r) => r.status === "rejected").length).toBe(1);
			expect((race.find((r) => r.status === "rejected") as PromiseRejectedResult).reason).toBeInstanceOf(PostConflictError);
		} finally {
			close();
		}
	});

	test("decodeBase64 bounds raw length and exact decoded size before decoding", () => {
		// Raw string > MAX_RAW_BASE64_LENGTH rejected before normalization
		const hugeWhitespace = " ".repeat(MAX_RAW_BASE64_LENGTH + 1);
		expect(() => decodeBase64(hugeWhitespace)).toThrow("10 MB");

		// Base64 encoding > 10 MiB decoded (10 MiB + 3 bytes = 13,981,020 base64 chars < 15 MiB raw cap)
		const overLimitChars = Math.ceil((MAX_IMAGE_BYTES + 3) / 3) * 4;
		const overLimitBase64 = "A".repeat(overLimitChars);
		expect(overLimitBase64.length).toBeLessThan(MAX_RAW_BASE64_LENGTH);
		expect(() => decodeBase64(overLimitBase64)).toThrow("10 MB");
	});

	test("CACHE_TAGS.post generates post-specific cache tags", () => {
		expect(CACHE_TAGS.post("studio-notes")).toBe("post:studio-notes");
	});
});
