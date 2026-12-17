import type { CollectionEntry } from "astro:content";

import type { Database, Env, PostType } from "../db";
import { getAllPostRowsWithSlugs, type PostRowWithSlugs } from "../db/queries";
import type { PublishedArtworkDetail } from "./artwork-content";
import type { PublicCollectionRef } from "./collection-content";
import { selectRelatedBySlug } from "./public-catalog";

export const VALID_POST_TYPES: PostType[] = [
	"announcement",
	"educational",
	"behind_the_scenes",
	"general",
];

export const TYPE_LABELS: Record<PostType, string> = {
	announcement: "Announcements",
	educational: "Educational",
	behind_the_scenes: "Behind the Scenes",
	general: "General",
};

export interface PublicPostData {
	title: string;
	excerpt?: string | null;
	postType: PostType;
	coverImageUrl?: string | null;
	publishedAt?: string | null;
	scheduledAt?: string | null;
	createdAt: string;
	updatedAt: string;
	locale: string;
	artworkSlugs: string[];
	collectionSlugs: string[];
}

export interface ContentPostEntry {
	source: "content";
	id: string;
	data: PublicPostData;
	entry: CollectionEntry<"posts">;
}

export interface TursoPostEntry {
	source: "turso";
	id: string;
	body: string;
	data: PublicPostData;
}

export type PostEntry = ContentPostEntry | TursoPostEntry;

type PostDateLike = {
	data: {
		publishedAt?: string | null;
		scheduledAt?: string | null;
		updatedAt: string;
	};
};

export interface PublishedPostDetail {
	post: PostEntry;
	artworks: PublishedArtworkDetail[];
	collections: PublicCollectionRef[];
}

export interface PostContentOptions {
	db?: Database;
	env?: Env;
	staticPosts?: PostEntry[];
	now?: Date;
}

function parseEntryDate(value: string | null | undefined) {
	if (!value) return null;
	const date = new Date(value);
	return Number.isNaN(date.getTime()) ? null : date;
}

export function getPostPublishedDate(post: PostDateLike) {
	return parseEntryDate(post.data.publishedAt ?? post.data.scheduledAt);
}

export function getPostPublishedTime(post: PostDateLike) {
	return getPostPublishedDate(post)?.toISOString();
}

export function getPostLastmodTime(post: PostDateLike) {
	const publishedAt = getPostPublishedDate(post);
	return new Date(Math.max(
		new Date(post.data.updatedAt).getTime(),
		publishedAt?.getTime() ?? 0,
	)).toISOString();
}

export function isPublishedPost(post: PostDateLike, now = new Date()) {
	const publishedAt = parseEntryDate(post.data.publishedAt);
	if (publishedAt) return publishedAt <= now;

	const scheduledAt = parseEntryDate(post.data.scheduledAt);
	return scheduledAt ? scheduledAt <= now : false;
}

function toContentPostEntry(entry: CollectionEntry<"posts">): ContentPostEntry {
	return {
		source: "content",
		id: entry.id,
		entry,
		data: {
			title: entry.data.title,
			excerpt: entry.data.excerpt ?? null,
			postType: entry.data.postType,
			coverImageUrl: entry.data.coverImageUrl ?? null,
			publishedAt: entry.data.publishedAt ?? null,
			scheduledAt: entry.data.scheduledAt ?? null,
			createdAt: entry.data.createdAt,
			updatedAt: entry.data.updatedAt,
			locale: entry.data.locale,
			artworkSlugs: entry.data.artworkSlugs,
			collectionSlugs: entry.data.collectionSlugs,
		},
	};
}

export function toTursoPostEntry(row: PostRowWithSlugs): TursoPostEntry {
	const postType = VALID_POST_TYPES.includes(row.postType as PostType)
		? (row.postType as PostType)
		: "general";
	return {
		source: "turso",
		id: row.slug,
		body: row.body,
		data: {
			title: row.title,
			excerpt: row.excerpt ?? null,
			postType,
			coverImageUrl: row.coverImageUrl ?? null,
			publishedAt: row.publishedAt ? row.publishedAt.toISOString() : null,
			scheduledAt: row.scheduledAt ? row.scheduledAt.toISOString() : null,
			createdAt: row.createdAt.toISOString(),
			updatedAt: row.updatedAt.toISOString(),
			locale: row.locale,
			artworkSlugs: row.artworkSlugs,
			collectionSlugs: row.collectionSlugs,
		},
	};
}

async function loadStaticPostEntries(): Promise<PostEntry[]> {
	try {
		const { getCollection } = await import("astro:content");
		const entries = await getCollection("posts");
		return entries.map(toContentPostEntry);
	} catch {
		return [];
	}
}

async function loadTursoPostEntries(options?: PostContentOptions): Promise<TursoPostEntry[]> {
	if (options?.db) {
		const rows = await getAllPostRowsWithSlugs(options.env ?? {}, options.db);
		return rows.map(toTursoPostEntry);
	}
	try {
		const env = options?.env ?? (await import("./runtime-env")).getRuntimeEnv();
		if (!env?.TURSO_DATABASE_URL) return [];
		const rows = await getAllPostRowsWithSlugs(env);
		return rows.map(toTursoPostEntry);
	} catch (error) {
		console.error("Failed to load Turso posts; falling back to static content", error);
		return [];
	}
}

export function mergePostEntries(staticPosts: PostEntry[], tursoPosts: PostEntry[]): PostEntry[] {
	const bySlug = new Map<string, PostEntry>();
	for (const post of staticPosts) {
		bySlug.set(post.id, post);
	}
	// Turso rows win on matching slug (including draft/unpublished overrides).
	for (const post of tursoPosts) {
		bySlug.set(post.id, post);
	}
	return [...bySlug.values()];
}

export async function getAllMergedPostEntries(options?: PostContentOptions): Promise<PostEntry[]> {
	const [staticPosts, tursoPosts] = await Promise.all([
		options?.staticPosts ? Promise.resolve(options.staticPosts) : loadStaticPostEntries(),
		loadTursoPostEntries(options),
	]);
	return mergePostEntries(staticPosts, tursoPosts);
}

export async function getPostRelatedArtworks(post: PostEntry) {
	if (post.data.artworkSlugs.length === 0) return [];
	const { getPublishedArtworkEntries } = await import("./artwork-content");
	const artworks = await getPublishedArtworkEntries();
	return selectRelatedBySlug(post.data.artworkSlugs, artworks, (detail) => detail.artwork.id);
}

export async function getPostRelatedCollections(post: PostEntry) {
	if (post.data.collectionSlugs.length === 0) return [];
	const { getPublishedCollectionsBySlugs } = await import("./collection-content");
	return getPublishedCollectionsBySlugs(post.data.collectionSlugs);
}

// Listing pages resolve covers for many posts at once; fetching the artwork
// catalog per post would be one query pair per row on every request.
export async function getPostCoverImages(posts: PostEntry[]) {
	const needsArtworkLookup = posts.some(
		(post) => !post.data.coverImageUrl && post.data.artworkSlugs.length > 0,
	);
	const artworks = needsArtworkLookup
		? await (await import("./artwork-content")).getPublishedArtworkEntries()
		: [];
	return posts.map((post) => {
		if (post.data.coverImageUrl) return post.data.coverImageUrl;
		const related = selectRelatedBySlug(
			post.data.artworkSlugs,
			artworks,
			(detail) => detail.artwork.id,
		)[0];
		return related?.defaultImageUrl ?? null;
	});
}

export async function getPublishedPostEntries(
	postType?: PostType,
	options?: PostContentOptions,
) {
	const now = options?.now ?? new Date();
	const posts = await getAllMergedPostEntries(options);
	return posts
		.filter((post) => isPublishedPost(post, now))
		.filter((post) => (postType ? post.data.postType === postType : true))
		.sort((left, right) => {
			const leftTime = getPostPublishedDate(left)?.getTime() ?? 0;
			const rightTime = getPostPublishedDate(right)?.getTime() ?? 0;
			return rightTime - leftTime;
		});
}

export async function getPublishedPostDetailBySlug(
	slug: string,
	options?: PostContentOptions,
): Promise<PublishedPostDetail | null> {
	const posts = await getPublishedPostEntries(undefined, options);
	const post = posts.find((entry) => entry.id === slug);
	if (!post) return null;

	const [artworks, collections] = await Promise.all([
		getPostRelatedArtworks(post),
		getPostRelatedCollections(post),
	]);
	return { post, artworks, collections };
}
