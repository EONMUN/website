# Connect an MCP client to EONMUN

Use the remote Streamable HTTP endpoint `https://eonmun.com/mcp` in a client
that supports OAuth 2.1 discovery, dynamic client registration, and
authorization code with S256 PKCE. For Claude Code:

```sh
claude mcp add --transport http eonmun https://eonmun.com/mcp
```

Use the same URL in a ChatGPT custom connector or an OAuth-capable MCP client.
A client that accepts only a bearer token needs an OAuth client or bridge to
obtain and refresh it. Sign in with a verified Google account listed in
`ADMIN_EMAILS`. Check the client name, return destination, and permissions on
the consent screen before approving.

| Permission | Tools |
| --- | --- |
| `posts:read` | `list_posts`, `read_post` (includes unpublished drafts) |
| `posts:edit` | `create_post`, `edit_post` |
| `posts:publish` | `publish_post` (publishes or unpublishes a post) |
| `media:upload` | `upload_image` (validates magic bytes, strips EXIF/GPS/XMP/PNG metadata, uploads to R2) |
| `offline_access` | Allows refresh between sessions |

## Concurrency & Media Notes

- For an existing post, keep the `id` (or `slug`) and `revision` returned by
  `read_post` or `create_post`. Pass that hash as `expectedRevision` when
  calling `edit_post` (and optionally `publish_post`). If another edit changed
  the post in the meantime, the call fails safely so you can re-read the latest
  revision before retrying.
- `upload_image` accepts base64-encoded image bytes (`JPEG`, `PNG`, or `WebP`,
  up to 10 MB), validates magic bytes via `validateImageFile`, strips
  EXIF/GPS/XMP/IPTC/COM, PNG text/eXIf, and WebP EXIF/XMP metadata via
  `stripImageMetadata` (failing closed on malformed files), and writes clean
  bytes to `R2_BUCKET` under `post-media/<uuid>.<ext>` (default) or
  `artwork-media/<uuid>.<ext>`.

## Operator setup

1. Add `https://eonmun.com/api/mcp-auth/callback/google` to the authorized
   redirect URIs on the site's existing Google OAuth client. Keep the existing
   `/api/auth/callback/google` callback for the browser admin console. The
   Worker reuses its existing `AUTH_SECRET`, `AUTH_GOOGLE_ID`,
   `AUTH_GOOGLE_SECRET`, and `ADMIN_EMAILS` configuration.
2. Give the production deploy token D1 edit permission. The `MCP_AUTH`
   database (`eonmun-mcp-auth`, bound in `code/wrangler.jsonc`) is migrated
   automatically before `wrangler deploy` on production deploys via:

   ```sh
   wrangler d1 migrations apply MCP_AUTH --remote
   ```

   This database holds live OAuth grants, sessions, dynamic clients, and
   signing keys.
3. After deploy, an unauthenticated request to `/mcp` returns a `401`
   challenge with `WWW-Authenticate` pointing to
   `/.well-known/oauth-protected-resource/mcp`. Follow its authorization server
   metadata (`/.well-known/oauth-authorization-server/api/mcp-auth`) to
   discover registration, authorization, token, and revocation endpoints.
   Access tokens expire after 15 minutes. Disconnect in the client using the
   advertised OAuth revocation endpoint to revoke refresh tokens.

For local development use a loopback origin (`http://localhost:4321` or
`http://127.0.0.1:4321`), a separate Google callback on that origin, and
`wrangler d1 migrations apply MCP_AUTH --local`. Hosted preview URLs do not
serve the `/mcp` connector.
