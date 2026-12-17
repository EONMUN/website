// CRITICAL: artwork image URLs are fixed to the public EONMUN R2 origin and
// validated against it before they are stored.
export const R2_PUBLIC_ORIGIN = "https://r2.eonmun.com";

export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

// SECURITY: the declared content type is attacker-controlled, so each accepted
// type also has to match its magic bytes before the file reaches R2.
const ascii = (bytes: Uint8Array, start: number, end: number) =>
	new TextDecoder().decode(bytes.subarray(start, end));

const startsWithBytes = (bytes: Uint8Array, expected: number[]) =>
	expected.every((value, index) => bytes[index] === value);

function hasAvifBrand(bytes: Uint8Array) {
	if (bytes.byteLength < 16 || ascii(bytes, 4, 8) !== "ftyp") return false;
	const boxSize = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0);
	if (boxSize < 16 || boxSize > bytes.byteLength || (boxSize - 16) % 4 !== 0) return false;
	const brands = [ascii(bytes, 8, 12)];
	for (let offset = 16; offset < boxSize; offset += 4) brands.push(ascii(bytes, offset, offset + 4));
	return brands.includes("avif") || brands.includes("avis");
}

const IMAGE_TYPES = new Map<string, { extension: string; matches: (bytes: Uint8Array) => boolean }>([
	["image/jpeg", { extension: "jpg", matches: (b) => startsWithBytes(b, [0xff, 0xd8, 0xff]) }],
	["image/png", { extension: "png", matches: (b) => startsWithBytes(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) }],
	["image/gif", { extension: "gif", matches: (b) => /^GIF8[79]a$/.test(ascii(b, 0, 6)) }],
	["image/webp", { extension: "webp", matches: (b) => ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 12) === "WEBP" }],
	["image/avif", { extension: "avif", matches: hasAvifBrand }],
]);

export class MediaValidationError extends Error {}
export class MediaStorageError extends Error {}

function readJpegOrientation(segment: Uint8Array): number {
	if (segment.byteLength < 14) return 1;
	if (ascii(segment, 0, 6) !== "Exif\0\0") return 1;
	const tiff = segment.subarray(6);
	const view = new DataView(tiff.buffer, tiff.byteOffset, tiff.byteLength);
	const little = tiff[0] === 0x49 && tiff[1] === 0x49;
	if (!little && !(tiff[0] === 0x4d && tiff[1] === 0x4d)) return 1;
	const ifdOffset = view.getUint32(4, little);
	if (ifdOffset + 2 > tiff.byteLength) return 1;
	const entries = view.getUint16(ifdOffset, little);
	for (let i = 0; i < entries; i++) {
		const entry = ifdOffset + 2 + i * 12;
		if (entry + 12 > tiff.byteLength) break;
		if (view.getUint16(entry, little) === 0x0112) {
			return view.getUint16(entry + 8, little);
		}
	}
	return 1;
}

function buildMinimalOrientationApp1(orientation: number): Uint8Array {
	// Minimal little-endian TIFF APP1 segment containing ONLY tag 0x0112 (Orientation):
	// zero GPS, zero camera make/model, zero timestamps, zero XMP.
	const buf = new Uint8Array(36);
	const view = new DataView(buf.buffer);
	buf[0] = 0xff;
	buf[1] = 0xe1;
	view.setUint16(2, 34, false); // APP1 length (excludes 2-byte marker)
	buf.set([0x45, 0x78, 0x69, 0x66, 0x00, 0x00], 4); // "Exif\0\0"
	buf.set([0x49, 0x49, 0x2a, 0x00], 10); // II, 42
	view.setUint32(14, 8, true); // IFD0 offset
	view.setUint16(18, 1, true); // 1 entry
	view.setUint16(20, 0x0112, true); // Orientation tag
	view.setUint16(22, 3, true); // SHORT
	view.setUint32(24, 1, true); // count = 1
	view.setUint16(28, orientation, true);
	view.setUint32(32, 0, true); // next IFD = 0
	return buf;
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
	const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
	const out = new Uint8Array(total);
	let offset = 0;
	for (const part of parts) {
		out.set(part, offset);
		offset += part.byteLength;
	}
	return out;
}

function stripJpegMetadata(bytes: Uint8Array): Uint8Array {
	if (bytes.byteLength < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
		throw new MediaValidationError("Malformed JPEG image: missing SOI marker");
	}
	const parts: Uint8Array[] = [bytes.subarray(0, 2)];
	let orientation = 1;
	let pos = 2;
	let sawEoi = false;

	while (pos < bytes.byteLength) {
		if (bytes[pos] !== 0xff) {
			throw new MediaValidationError("Malformed JPEG image: expected marker prefix");
		}
		while (pos < bytes.byteLength && bytes[pos] === 0xff) {
			pos++;
		}
		if (pos >= bytes.byteLength) {
			throw new MediaValidationError("Truncated JPEG image: incomplete marker");
		}
		const marker = bytes[pos];
		pos++;

		if (marker === 0xd9) {
			parts.push(new Uint8Array([0xff, 0xd9]));
			sawEoi = true;
			// Drop any trailing bytes after EOI.
			break;
		}
		if (marker === 0x00 || marker === 0xd8) {
			throw new MediaValidationError("Malformed JPEG image: unexpected marker");
		}
		if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
			parts.push(new Uint8Array([0xff, marker]));
			continue;
		}

		if (pos + 2 > bytes.byteLength) {
			throw new MediaValidationError("Truncated JPEG image: incomplete segment length");
		}
		const segLen = (bytes[pos] << 8) | bytes[pos + 1];
		const segEnd = pos + segLen;
		if (segLen < 2 || segEnd > bytes.byteLength) {
			throw new MediaValidationError("Malformed JPEG image: invalid segment length");
		}

		if (marker === 0xda) {
			// Start of Scan: keep header, then scan entropy-coded data to the next real marker.
			parts.push(new Uint8Array([0xff, 0xda]));
			parts.push(bytes.subarray(pos, segEnd));
			pos = segEnd;
			const scanStart = pos;
			let foundNextMarker = false;
			while (pos < bytes.byteLength) {
				if (bytes[pos] !== 0xff) {
					pos++;
					continue;
				}
				let next = pos + 1;
				while (next < bytes.byteLength && bytes[next] === 0xff) {
					next++;
				}
				if (next >= bytes.byteLength) {
					throw new MediaValidationError("Truncated JPEG image: unterminated scan data");
				}
				const scanMarker = bytes[next];
				if (scanMarker === 0x00 || (scanMarker >= 0xd0 && scanMarker <= 0xd7)) {
					// Stuffed 0xFF 0x00 or restart marker RST0..RST7 belongs to entropy-coded data.
					pos = next + 1;
					continue;
				}
				foundNextMarker = true;
				break;
			}
			if (!foundNextMarker) {
				throw new MediaValidationError("Truncated JPEG image: missing marker after scan data");
			}
			parts.push(bytes.subarray(scanStart, pos));
			continue;
		}

		const payload = bytes.subarray(pos + 2, segEnd);
		if (marker === 0xe1) {
			if (orientation === 1) orientation = readJpegOrientation(payload);
			// Drop all APP1 (EXIF, GPS, XMP)
		} else if (marker === 0xed || marker === 0xfe) {
			// Drop APP13 (IPTC/Photoshop) and COM (comments)
		} else {
			parts.push(new Uint8Array([0xff, marker]));
			parts.push(bytes.subarray(pos, segEnd));
		}
		pos = segEnd;
	}

	if (!sawEoi) {
		throw new MediaValidationError("Truncated JPEG image: missing EOI marker");
	}
	if (orientation >= 2 && orientation <= 8) {
		parts.splice(1, 0, buildMinimalOrientationApp1(orientation));
	}
	return concatBytes(parts);
}

function stripPngMetadata(bytes: Uint8Array): Uint8Array {
	if (bytes.byteLength < 8 || !startsWithBytes(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
		throw new MediaValidationError("Malformed PNG image: invalid signature");
	}
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const parts: Uint8Array[] = [bytes.subarray(0, 8)];
	let pos = 8;
	let sawIend = false;
	while (pos < bytes.byteLength) {
		if (pos + 12 > bytes.byteLength) {
			throw new MediaValidationError("Truncated PNG image: incomplete chunk");
		}
		const len = view.getUint32(pos, false);
		const end = pos + 12 + len;
		if (len > 0x7fffffff || end > bytes.byteLength) {
			throw new MediaValidationError("Malformed PNG image: invalid chunk length");
		}
		const type = ascii(bytes, pos + 4, pos + 8);
		if (!/^[A-Za-z]{4}$/.test(type)) {
			throw new MediaValidationError("Malformed PNG image: invalid chunk type");
		}
		if (type !== "eXIf" && type !== "tEXt" && type !== "iTXt" && type !== "zTXt") {
			parts.push(bytes.subarray(pos, end));
		}
		pos = end;
		if (type === "IEND") {
			sawIend = true;
			break;
		}
	}
	if (!sawIend) {
		throw new MediaValidationError("Truncated PNG image: missing IEND chunk");
	}
	return concatBytes(parts);
}

function stripWebpMetadata(bytes: Uint8Array): Uint8Array {
	if (bytes.byteLength < 12 || ascii(bytes, 0, 4) !== "RIFF" || ascii(bytes, 8, 12) !== "WEBP") {
		throw new MediaValidationError("Malformed WebP image: invalid RIFF header");
	}
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const riffSize = view.getUint32(4, true);
	const riffEnd = 8 + riffSize;
	if (riffSize < 4 || riffEnd > bytes.byteLength) {
		throw new MediaValidationError("Malformed WebP image: invalid RIFF size");
	}

	const keptChunks: Uint8Array[] = [];
	let chunksTotal = 0;
	let pos = 12;
	while (pos < riffEnd) {
		if (pos + 8 > riffEnd) {
			throw new MediaValidationError("Truncated WebP image: incomplete chunk header");
		}
		const fourcc = ascii(bytes, pos, pos + 4);
		const chunkSize = view.getUint32(pos + 4, true);
		const pad = chunkSize & 1;
		const payloadEnd = pos + 8 + chunkSize;
		const nextPos = payloadEnd + pad;
		if (payloadEnd > riffEnd || nextPos > riffEnd) {
			throw new MediaValidationError("Malformed WebP image: invalid chunk length");
		}
		if (fourcc === "EXIF" || fourcc === "XMP ") {
			// Drop EXIF and XMP metadata chunks.
		} else if (fourcc === "VP8X") {
			if (chunkSize < 10) {
				throw new MediaValidationError("Malformed WebP image: invalid VP8X chunk");
			}
			const copy = new Uint8Array(bytes.subarray(pos, nextPos));
			// Clear EXIF (0x08) and XMP (0x04) feature flags while preserving ICC/Alpha/Animation.
			copy[8] &= ~0x0c;
			keptChunks.push(copy);
			chunksTotal += copy.byteLength;
		} else {
			const chunk = bytes.subarray(pos, nextPos);
			keptChunks.push(chunk);
			chunksTotal += chunk.byteLength;
		}
		pos = nextPos;
	}

	if (keptChunks.length === 0) {
		throw new MediaValidationError("Malformed WebP image: no image chunks found");
	}

	const header = new Uint8Array(12);
	const headerView = new DataView(header.buffer);
	header.set([0x52, 0x49, 0x46, 0x46], 0); // "RIFF"
	headerView.setUint32(4, 4 + chunksTotal, true);
	header.set([0x57, 0x45, 0x42, 0x50], 8); // "WEBP"
	return concatBytes([header, ...keptChunks]);
}

/**
 * Strip EXIF/GPS/XMP/IPTC/text metadata before writing public images to R2.
 * Preserves ICC color profiles and minimal JPEG Orientation when Orientation != 1.
 * Fails closed with MediaValidationError on malformed JPEG, PNG, or WebP containers.
 */
export function stripImageMetadata(bytes: Uint8Array, contentType: string): Uint8Array {
	if (contentType === "image/jpeg") return stripJpegMetadata(bytes);
	if (contentType === "image/png") return stripPngMetadata(bytes);
	if (contentType === "image/webp") return stripWebpMetadata(bytes);
	return bytes;
}

export async function validateImageFile(file: File) {
	const type = IMAGE_TYPES.get(file.type);
	if (!type) throw new MediaValidationError("Only JPEG, PNG, WebP, GIF, and AVIF images are accepted");
	if (file.size === 0 || file.size > MAX_IMAGE_BYTES) throw new MediaValidationError("Each image must be no larger than 10 MB");
	const bytes = new Uint8Array(await file.slice(0, Math.min(file.size, 4096)).arrayBuffer());
	if (!type.matches(bytes)) throw new MediaValidationError("File content does not match its image type");
	return type.extension;
}

export async function uploadArtworkMedia(bucket: R2Bucket, files: File[]) {
	// Validate the complete batch before the first irreversible object write.
	const validated: { file: File; extension: string }[] = [];
	for (const file of files) {
		validated.push({ file, extension: await validateImageFile(file) });
	}

	const uploaded: { key: string; url: string; contentType: string }[] = [];
	for (const { file, extension } of validated) {
		const cleanBytes = stripImageMetadata(new Uint8Array(await file.arrayBuffer()), file.type);
		const { key, url, contentType } = await putImage(
			bucket,
			`artwork-media/${crypto.randomUUID()}.${extension}`,
			cleanBytes,
			file.type,
		);
		uploaded.push({ key, url, contentType });
	}
	return uploaded;
}

/** Write already-validated, metadata-stripped image bytes to R2. */
export async function putImage(bucket: R2Bucket, key: string, bytes: Uint8Array, contentType: string) {
	try {
		const result = await bucket.put(key, bytes, { httpMetadata: { contentType } });
		if (!result) throw new Error("R2 did not confirm the upload");
	} catch (error) {
		throw new MediaStorageError(error instanceof Error ? error.message : "R2 upload failed");
	}
	return { key, url: `${R2_PUBLIC_ORIGIN}/${key}`, contentType, sizeBytes: bytes.byteLength };
}

export async function handleArtworkMediaUpload(request: Request, env: { R2_BUCKET?: R2Bucket }) {
	if (!env.R2_BUCKET) return Response.json({ error: "R2 media storage is unavailable" }, { status: 503 });
	try {
		const form = await request.formData();
		const files = form.getAll("images").filter((value): value is File => value instanceof File);
		if (files.length === 0) return Response.json({ error: "At least one image is required" }, { status: 400 });
		return Response.json({ images: await uploadArtworkMedia(env.R2_BUCKET, files) }, { status: 201 });
	} catch (error) {
		const message = error instanceof Error ? error.message : "Upload failed";
		console.error(JSON.stringify({ message: "artwork media upload failed", error: message }));
		return Response.json(
			{ error: message },
			{ status: error instanceof MediaStorageError ? 502 : 400 },
		);
	}
}
