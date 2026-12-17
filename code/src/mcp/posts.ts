import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
	MAX_RAW_BASE64_LENGTH,
	MCP_IMAGE_CONTENT_TYPES,
	UPLOAD_FOLDERS,
	VALID_POST_TYPES,
	type MediaService,
	type PostSummary,
	type PostsService,
} from "./service";

const postTypeSchema = z.enum(VALID_POST_TYPES);
const revisionSchema = z.string().regex(/^[a-f0-9]{64}$/);
const bodySchema = z.string().max(500_000);
const selectorShape = {
	id: z.number().int().positive().optional(),
	slug: z.string().min(1).optional(),
};

const text = (data: unknown) => ({
	content: [{ type: "text" as const, text: JSON.stringify(data) }],
});

export interface PostChangeEvent {
	post: PostSummary;
	previousSlug?: string;
}

export interface EonmunMcpServices {
	posts: PostsService;
	media: MediaService;
}

export function eonmunMcpHandler(
	services: EonmunMcpServices,
	scopes: Set<string>,
	afterPostChange?: (event: PostChangeEvent) => Promise<void>,
) {
	async function notifyPostChange(
		result: PostSummary,
		previousSlug?: string,
		actionLabel = "Updated post",
	) {
		if (!afterPostChange) return text(result);
		try {
			await afterPostChange({ post: result, previousSlug });
		} catch {
			return text({
				...result,
				warning: `${actionLabel}. Public cache refresh did not finish.`,
			});
		}
		return text(result);
	}

	return createMcpHandler(() => {
		const server = new McpServer({ name: "eonmun-mcp", version: "1.0.0" });

		if (scopes.has("posts:read")) {
			server.registerTool(
				"list_posts",
				{
					description:
						"List published posts and unpublished drafts. Keep the id/slug and revision when editing.",
					annotations: { readOnlyHint: true },
					inputSchema: z.object({
						offset: z.number().int().min(0).default(0),
						limit: z.number().int().min(1).max(100).default(30),
						status: z.enum(["all", "published", "draft"]).default("all"),
						postType: postTypeSchema.optional(),
					}),
				},
				async (input) => text(await services.posts.listPosts(input)),
			);

			server.registerTool(
				"read_post",
				{
					description:
						"Read a post's metadata, Markdown body, publication status, and revision hash by id or slug.",
					annotations: { readOnlyHint: true },
					inputSchema: z.object(selectorShape),
				},
				async (selector) => text(await services.posts.readPost(selector)),
			);
		}

		if (scopes.has("posts:edit")) {
			server.registerTool(
				"create_post",
				{
					description:
						"Create a new unpublished draft post. Returns the created post including its revision hash. Setting scheduledAt requires posts:publish.",
					inputSchema: z.object({
						title: z.string().min(1).max(300),
						slug: z.string().min(1).optional(),
						body: bodySchema.default(""),
						excerpt: z.string().max(1000).nullable().optional(),
						postType: postTypeSchema.default("general"),
						coverImageUrl: z.string().nullable().optional(),
						scheduledAt: z.string().nullable().optional(),
						locale: z.string().min(2).max(16).default("en"),
					}),
				},
				async (input) => {
					if (
						input.scheduledAt !== undefined &&
						input.scheduledAt !== null &&
						input.scheduledAt.trim() !== "" &&
						!scopes.has("posts:publish")
					) {
						throw new Error("Setting scheduledAt requires the posts:publish scope.");
					}
					const created = await services.posts.createPost(input);
					if (created.scheduledAt) {
						return notifyPostChange(created, undefined, "Created scheduled post");
					}
					return text(created);
				},
			);

			server.registerTool(
				"edit_post",
				{
					description:
						"Edit an existing post against the exact revision returned by read_post. Omitted fields are preserved. Changing scheduledAt requires posts:publish.",
					inputSchema: z.object({
						...selectorShape,
						expectedRevision: revisionSchema,
						title: z.string().min(1).max(300).optional(),
						newSlug: z.string().min(1).optional(),
						body: bodySchema.optional(),
						excerpt: z.string().max(1000).nullable().optional(),
						postType: postTypeSchema.optional(),
						coverImageUrl: z.string().nullable().optional(),
						scheduledAt: z.string().nullable().optional(),
						locale: z.string().min(2).max(16).optional(),
					}),
				},
				async (input) => {
					if (input.scheduledAt !== undefined && !scopes.has("posts:publish")) {
						throw new Error("Changing scheduledAt requires the posts:publish scope.");
					}
					let previousSlug = input.slug;
					if (input.newSlug !== undefined && !previousSlug && input.id !== undefined) {
						const current = await services.posts.readPost({ id: input.id });
						previousSlug = current.slug;
					}
					const updated = await services.posts.editPost(input);
					return notifyPostChange(updated, previousSlug, "Updated post");
				},
			);
		}

		if (scopes.has("posts:publish")) {
			server.registerTool(
				"publish_post",
				{
					description:
						"Publish or unpublish a post on the public website. Pass published: false to unpublish.",
					annotations: { destructiveHint: true },
					inputSchema: z.object({
						...selectorShape,
						published: z.boolean().default(true),
						expectedRevision: revisionSchema.optional(),
					}),
				},
				async (input) => {
					const result = await services.posts.publishPost(input);
					return notifyPostChange(
						result,
						undefined,
						"Updated publication state",
					);
				},
			);
		}

		if (scopes.has("media:upload")) {
			server.registerTool(
				"upload_image",
				{
					description:
						"Upload a base64-encoded JPEG, PNG, or WebP image to EONMUN R2 storage after validating magic bytes and stripping EXIF/GPS/XMP/IPTC/COM/PNG metadata.",
					inputSchema: z.object({
						data: z.string().min(1).max(MAX_RAW_BASE64_LENGTH),
						filename: z.string().min(1).max(255),
						contentType: z.enum(MCP_IMAGE_CONTENT_TYPES),
						folder: z.enum(UPLOAD_FOLDERS).default("post-media"),
					}),
				},
				async (input) => text(await services.media.uploadImage(input)),
			);
		}

		return server;
	});
}
