import { and, desc, eq, isNotNull, isNull, sql } from "drizzle-orm";
import {
	posts,
	type Database,
	type PostType,
	type SelectPost,
} from "../db";
import {
	MAX_IMAGE_BYTES,
	MediaStorageError,
	MediaValidationError,
	putImage,
	stripImageMetadata,
	validateImageFile,
} from "../lib/media";
import { SLUG_PATTERN, slugify } from "../lib/slug";

export const VALID_POST_TYPES = [
	"announcement",
	"educational",
	"behind_the_scenes",
	"general",
] as const;

export const UPLOAD_FOLDERS = ["post-media", "artwork-media"] as const;
export type UploadFolder = (typeof UPLOAD_FOLDERS)[number];

export const MCP_IMAGE_CONTENT_TYPES = [
	"image/jpeg",
	"image/png",
	"image/webp",
] as const;
export type McpImageContentType = (typeof MCP_IMAGE_CONTENT_TYPES)[number];

// 10 MiB decoded = 13,981,016 base64 chars; allow modest whitespace/data-URL overhead
// while bounding raw input BEFORE string normalization or base64 decoding.
export const MAX_RAW_BASE64_LENGTH = 15 * 1024 * 1024;

export class PostConflictError extends Error {}
export class PostNotFoundError extends Error {}

export interface PostSummary {
	id: number;
	title: string;
	slug: string;
	excerpt: string | null;
	postType: PostType;
	coverImageUrl: string | null;
	locale: string;
	status: "published" | "draft";
	publishedAt: string | null;
	scheduledAt: string | null;
	createdAt: string;
	updatedAt: string;
	version: number;
	revision: string;
}

export interface PostDetail extends PostSummary {
	body: string;
}

export type UploadedImage = Awaited<ReturnType<typeof putImage>>;

export interface ListPostsInput {
	offset: number;
	limit: number;
	status?: "all" | "published" | "draft";
	postType?: PostType;
}

export interface PostSelector {
	id?: number;
	slug?: string;
}

export interface CreatePostInput {
	title: string;
	slug?: string;
	body: string;
	excerpt?: string | null;
	postType?: PostType;
	coverImageUrl?: string | null;
	scheduledAt?: string | null;
	locale?: string;
}

export interface EditPostInput extends PostSelector {
	expectedRevision: string;
	title?: string;
	newSlug?: string;
	body?: string;
	excerpt?: string | null;
	postType?: PostType;
	coverImageUrl?: string | null;
	scheduledAt?: string | null;
	locale?: string;
}

export interface PublishPostInput extends PostSelector {
	published: boolean;
	expectedRevision?: string;
}

export interface UploadImageInput {
	data: string;
	filename: string;
	contentType: McpImageContentType;
	folder?: UploadFolder;
}

export interface PostsService {
	listPosts(input: ListPostsInput): Promise<PostSummary[]>;
	readPost(selector: PostSelector): Promise<PostDetail>;
	createPost(input: CreatePostInput): Promise<PostDetail>;
	editPost(input: EditPostInput): Promise<PostDetail>;
	publishPost(input: PublishPostInput): Promise<PostSummary>;
}

export interface MediaService {
	uploadImage(input: UploadImageInput): Promise<UploadedImage>;
}

const isoOrNull = (value: Date | null | undefined) =>
	value ? value.toISOString() : null;

export async function computePostRevision(post: SelectPost): Promise<string> {
	const canonical = JSON.stringify({
		id: post.id,
		version: post.version,
		title: post.title,
		slug: post.slug,
		body: post.body,
		excerpt: post.excerpt ?? null,
		postType: post.postType,
		coverImageUrl: post.coverImageUrl ?? null,
		publishedAt: isoOrNull(post.publishedAt),
		scheduledAt: isoOrNull(post.scheduledAt),
		locale: post.locale,
		updatedAt: post.updatedAt.toISOString(),
	});
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(canonical),
	);
	return Array.from(new Uint8Array(digest), (b) =>
		b.toString(16).padStart(2, "0"),
	).join("");
}

async function toSummary(post: SelectPost): Promise<PostSummary> {
	return {
		id: post.id,
		title: post.title,
		slug: post.slug,
		excerpt: post.excerpt ?? null,
		postType: post.postType as PostType,
		coverImageUrl: post.coverImageUrl ?? null,
		locale: post.locale,
		status: post.publishedAt ? "published" : "draft",
		publishedAt: isoOrNull(post.publishedAt),
		scheduledAt: isoOrNull(post.scheduledAt),
		createdAt: post.createdAt.toISOString(),
		updatedAt: post.updatedAt.toISOString(),
		version: post.version,
		revision: await computePostRevision(post),
	};
}

async function toDetail(post: SelectPost): Promise<PostDetail> {
	return {
		...(await toSummary(post)),
		body: post.body,
	};
}

function normalizeSlug(raw: string): string {
	const trimmed = raw.trim().toLowerCase();
	if (!SLUG_PATTERN.test(trimmed)) {
		throw new Error(
			"Slug must contain only lowercase letters, numbers, and single hyphens.",
		);
	}
	return trimmed;
}

function parseOptionalDate(value: string | null | undefined): Date | null {
	if (value === null || value === undefined || value === "") return null;
	const parsed = new Date(value);
	if (Number.isNaN(parsed.getTime())) {
		throw new Error(`Invalid ISO timestamp: ${value}`);
	}
	return parsed;
}

function validateCoverImageUrl(url: string | null | undefined): string | null {
	if (url === null || url === undefined || url.trim() === "") return null;
	let parsed: URL;
	try {
		parsed = new URL(url.trim());
	} catch {
		throw new Error("coverImageUrl must be a valid HTTPS URL.");
	}
	if (parsed.protocol !== "https:") {
		throw new Error("coverImageUrl must use HTTPS.");
	}
	return parsed.toString();
}

async function findPost(db: Database, selector: PostSelector): Promise<SelectPost> {
	if (selector.id === undefined && !selector.slug) {
		throw new Error("Provide either id or slug to identify a post.");
	}
	const condition =
		selector.id !== undefined
			? eq(posts.id, selector.id)
			: eq(posts.slug, selector.slug!);
	const [row] = await db.select().from(posts).where(condition).limit(1);
	if (!row) {
		throw new PostNotFoundError("Post not found.");
	}
	return row;
}

async function assertRevision(
	post: SelectPost,
	expected: string,
	action: "saving" | "publishing",
) {
	if ((await computePostRevision(post)) !== expected) {
		throw new PostConflictError(
			`Post has changed. Read the current revision before ${action}.`,
		);
	}
}

export function createPostsService(db: Database): PostsService {
	return {
		async listPosts({ offset, limit, status = "all", postType }) {
			const conditions = [];
			if (status === "published") conditions.push(isNotNull(posts.publishedAt));
			if (status === "draft") conditions.push(isNull(posts.publishedAt));
			if (postType) conditions.push(eq(posts.postType, postType));

			const rows = await db
				.select()
				.from(posts)
				.where(conditions.length > 0 ? and(...conditions) : undefined)
				.orderBy(desc(posts.updatedAt), desc(posts.id))
				.limit(limit)
				.offset(offset);

			return Promise.all(rows.map(toSummary));
		},

		async readPost(selector) {
			return toDetail(await findPost(db, selector));
		},

		async createPost(input) {
			const resolvedSlug = normalizeSlug(
				input.slug && input.slug.trim().length > 0
					? input.slug
					: slugify(input.title),
			);
			const now = new Date();
			const [created] = await db
				.insert(posts)
				.values({
					title: input.title.trim(),
					slug: resolvedSlug,
					body: input.body,
					excerpt: input.excerpt ?? null,
					postType: input.postType ?? "general",
					coverImageUrl: validateCoverImageUrl(input.coverImageUrl),
					publishedAt: null,
					scheduledAt: parseOptionalDate(input.scheduledAt),
					locale: input.locale?.trim() || "en",
					createdAt: now,
					updatedAt: now,
				})
				.returning();
			if (!created) throw new Error("Failed to create post.");
			return toDetail(created);
		},

		async editPost(input) {
			const existing = await findPost(db, input);
			await assertRevision(existing, input.expectedRevision, "saving");

			const nextCoverImageUrl =
				input.coverImageUrl !== undefined
					? validateCoverImageUrl(input.coverImageUrl)
					: existing.coverImageUrl;
			const nextScheduledAt =
				input.scheduledAt !== undefined
					? parseOptionalDate(input.scheduledAt)
					: existing.scheduledAt;

			const [updated] = await db
				.update(posts)
				.set({
					title: input.title?.trim() ?? existing.title,
					slug: input.newSlug !== undefined ? normalizeSlug(input.newSlug) : existing.slug,
					body: input.body ?? existing.body,
					excerpt: input.excerpt !== undefined ? input.excerpt : existing.excerpt,
					postType: input.postType ?? existing.postType,
					coverImageUrl: nextCoverImageUrl,
					scheduledAt: nextScheduledAt,
					locale: input.locale !== undefined ? input.locale.trim() || "en" : existing.locale,
					version: sql`${posts.version} + 1`,
					updatedAt: new Date(),
				})
				.where(and(eq(posts.id, existing.id), eq(posts.version, existing.version)))
				.returning();

			if (!updated) {
				throw new PostConflictError(
					"Post has changed. Read the current revision before saving.",
				);
			}
			return toDetail(updated);
		},

		async publishPost(input) {
			const existing = await findPost(db, input);
			if (input.expectedRevision !== undefined) {
				await assertRevision(existing, input.expectedRevision, "publishing");
			}

			const now = new Date();
			const publishedAt = input.published
				? (existing.publishedAt ?? now)
				: null;

			const [updated] = await db
				.update(posts)
				.set({
					publishedAt,
					version: sql`${posts.version} + 1`,
					updatedAt: now,
				})
				.where(and(eq(posts.id, existing.id), eq(posts.version, existing.version)))
				.returning();

			if (!updated) {
				throw new PostConflictError(
					"Post has changed. Read the current revision before publishing.",
				);
			}
			return toSummary(updated);
		},
	};
}

export function decodeBase64(input: string): Uint8Array<ArrayBuffer> {
	// Bound raw input length BEFORE regex normalization or base64 decoding.
	if (input.length > MAX_RAW_BASE64_LENGTH) {
		throw new MediaValidationError("Each image must be no larger than 10 MB");
	}
	const stripped = input.replace(/^data:[^;]+;base64,/i, "").replace(/\s+/g, "");
	if (stripped.length === 0) {
		throw new MediaValidationError("Image data must not be empty.");
	}
	if (!/^[A-Za-z0-9+/]+={0,2}$/.test(stripped) || stripped.length % 4 !== 0) {
		throw new MediaValidationError("Image data must be valid base64.");
	}
	const padding = stripped.endsWith("==") ? 2 : stripped.endsWith("=") ? 1 : 0;
	const decodedLength = (stripped.length / 4) * 3 - padding;
	if (decodedLength === 0) {
		throw new MediaValidationError("Image data must not be empty.");
	}
	if (decodedLength > MAX_IMAGE_BYTES) {
		throw new MediaValidationError("Each image must be no larger than 10 MB");
	}
	const binary = atob(stripped);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) {
		bytes[i] = binary.charCodeAt(i);
	}
	return bytes;
}

export function createMediaService(bucket: R2Bucket | undefined): MediaService {
	return {
		async uploadImage({ data, filename, contentType, folder = "post-media" }) {
			if (!bucket) {
				throw new MediaStorageError("R2 media storage is unavailable.");
			}
			if (!MCP_IMAGE_CONTENT_TYPES.includes(contentType)) {
				throw new MediaValidationError(
					"Only JPEG, PNG, and WebP images are accepted by MCP upload.",
				);
			}
			const rawBytes = decodeBase64(data);
			const file = new File([rawBytes], filename || "upload", {
				type: contentType,
			});
			const extension = await validateImageFile(file);
			const cleanBytes = stripImageMetadata(rawBytes, contentType);
			return putImage(bucket, `${folder}/${crypto.randomUUID()}.${extension}`, cleanBytes, contentType);
		},
	};
}
