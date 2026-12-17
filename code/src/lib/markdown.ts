// Safe Markdown-to-HTML renderer for Turso-backed posts.
// Escapes raw HTML by default and only allows safe URL schemes for links and images.

function escapeHtml(text: string): string {
	return text
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&#39;");
}

function sanitizeUrl(raw: string, allowMailto: boolean): string | null {
	const trimmed = raw.trim();
	if (!trimmed) return null;
	if (trimmed.startsWith("/") && !trimmed.startsWith("//")) return trimmed;
	try {
		const parsed = new URL(trimmed);
		if (parsed.protocol === "https:" || parsed.protocol === "http:") {
			return parsed.toString();
		}
		if (allowMailto && parsed.protocol === "mailto:") {
			return parsed.toString();
		}
	} catch {
		return null;
	}
	return null;
}

function renderInline(raw: string): string {
	const escaped = escapeHtml(raw);
	const codeSpans: string[] = [];
	const withCodePlaceholders = escaped.replace(/`([^`]+)`/g, (_match, code: string) => {
		const index = codeSpans.push(`<code>${code}</code>`) - 1;
		return `\u0000CODE${index}\u0000`;
	});

	let out = withCodePlaceholders
		// Images: ![alt](url)
		.replace(/!\[([^\]]*)\]\(([^)]+)\)/g, (_match, alt: string, url: string) => {
			const safe = sanitizeUrl(url, false);
			if (!safe) return alt;
			return `<img src="${escapeHtml(safe)}" alt="${alt}" loading="lazy" />`;
		})
		// Links: [label](url)
		.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_match, label: string, url: string) => {
			const safe = sanitizeUrl(url, true);
			if (!safe) return label;
			return `<a href="${escapeHtml(safe)}">${label}</a>`;
		})
		// Bold
		.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
		.replace(/__([^_]+)__/g, "<strong>$1</strong>")
		// Italic
		.replace(/(^|[^*])\*([^*]+)\*(?!\*)/g, "$1<em>$2</em>")
		.replace(/(^|[^_])_([^_]+)_(?!_)/g, "$1<em>$2</em>");

	out = out.replace(/\u0000CODE(\d+)\u0000/g, (_match, index: string) => codeSpans[Number(index)] ?? "");
	return out;
}

export function renderMarkdownToHtml(markdown: string): string {
	const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
	const blocks: string[] = [];
	let i = 0;

	while (i < lines.length) {
		const line = lines[i];

		// Blank lines
		if (line.trim() === "") {
			i++;
			continue;
		}

		// Fenced code blocks
		const fenceMatch = line.match(/^```([\w-]*)\s*$/);
		if (fenceMatch) {
			const lang = fenceMatch[1];
			const codeLines: string[] = [];
			i++;
			while (i < lines.length && !/^```\s*$/.test(lines[i])) {
				codeLines.push(lines[i]);
				i++;
			}
			if (i < lines.length) i++;
			const langAttr = lang ? ` class="language-${escapeHtml(lang)}"` : "";
			blocks.push(`<pre><code${langAttr}>${escapeHtml(codeLines.join("\n"))}</code></pre>`);
			continue;
		}

		// Headings
		const headingMatch = line.match(/^(#{1,6})\s+(.+?)\s*#*$/);
		if (headingMatch) {
			const level = headingMatch[1].length;
			blocks.push(`<h${level}>${renderInline(headingMatch[2])}</h${level}>`);
			i++;
			continue;
		}

		// Horizontal rule
		if (/^(\*\s*\*\s*\*|-\s*-\s*-|_\s*_\s*_)\s*$/.test(line.trim())) {
			blocks.push("<hr />");
			i++;
			continue;
		}

		// Blockquote
		if (/^>\s?/.test(line)) {
			const quoteLines: string[] = [];
			while (i < lines.length && /^>\s?/.test(lines[i])) {
				quoteLines.push(lines[i].replace(/^>\s?/, ""));
				i++;
			}
			blocks.push(`<blockquote>${renderMarkdownToHtml(quoteLines.join("\n"))}</blockquote>`);
			continue;
		}

		// Unordered list
		if (/^\s*[-*+]\s+/.test(line)) {
			const items: string[] = [];
			while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
				items.push(`<li>${renderInline(lines[i].replace(/^\s*[-*+]\s+/, ""))}</li>`);
				i++;
			}
			blocks.push(`<ul>${items.join("")}</ul>`);
			continue;
		}

		// Ordered list
		if (/^\s*\d+\.\s+/.test(line)) {
			const items: string[] = [];
			while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
				items.push(`<li>${renderInline(lines[i].replace(/^\s*\d+\.\s+/, ""))}</li>`);
				i++;
			}
			blocks.push(`<ol>${items.join("")}</ol>`);
			continue;
		}

		// Paragraph
		const paraLines: string[] = [];
		while (
			i < lines.length &&
			lines[i].trim() !== "" &&
			!/^```/.test(lines[i]) &&
			!/^#{1,6}\s+/.test(lines[i]) &&
			!/^>\s?/.test(lines[i]) &&
			!/^\s*[-*+]\s+/.test(lines[i]) &&
			!/^\s*\d+\.\s+/.test(lines[i]) &&
			!/^(\*\s*\*\s*\*|-\s*-\s*-|_\s*_\s*_)\s*$/.test(lines[i].trim())
		) {
			paraLines.push(lines[i]);
			i++;
		}
		blocks.push(`<p>${renderInline(paraLines.join("\n")).replaceAll("\n", "<br />")}</p>`);
	}

	return blocks.join("\n");
}
