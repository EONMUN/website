import { expect, test } from "bun:test";
import { MediaValidationError, stripImageMetadata, uploadArtworkMedia } from "./media";

function makeSegment(marker: number, payload: Uint8Array): Uint8Array {
	const out = new Uint8Array(4 + payload.byteLength);
	out[0] = 0xff;
	out[1] = marker;
	const len = payload.byteLength + 2;
	out[2] = (len >> 8) & 0xff;
	out[3] = len & 0xff;
	out.set(payload, 4);
	return out;
}

function makeExifPayload(orientation: number, includeGps: boolean): Uint8Array {
	// Little-endian TIFF with Orientation (0x0112) and optional GPSInfo pointer (0x8825)
	const count = includeGps ? 2 : 1;
	const buf = new Uint8Array(6 + 8 + 2 + count * 12 + 4);
	const view = new DataView(buf.buffer);
	buf.set([0x45, 0x78, 0x69, 0x66, 0x00, 0x00], 0); // Exif\0\0
	buf.set([0x49, 0x49, 0x2a, 0x00], 6); // II 42
	view.setUint32(10, 8, true);
	view.setUint16(14, count, true);
	view.setUint16(16, 0x0112, true);
	view.setUint16(18, 3, true);
	view.setUint32(20, 1, true);
	view.setUint16(24, orientation, true);
	if (includeGps) {
		view.setUint16(28, 0x8825, true);
		view.setUint16(30, 4, true);
		view.setUint32(32, 1, true);
		view.setUint32(36, 999, true);
	}
	return buf;
}

function concat(...arrays: Uint8Array[]): Uint8Array {
	const total = arrays.reduce((s, a) => s + a.byteLength, 0);
	const out = new Uint8Array(total);
	let off = 0;
	for (const a of arrays) {
		out.set(a, off);
		off += a.byteLength;
	}
	return out;
}

function makePngChunk(type: string, data: Uint8Array): Uint8Array {
	const out = new Uint8Array(12 + data.byteLength);
	const view = new DataView(out.buffer);
	view.setUint32(0, data.byteLength, false);
	out.set(new TextEncoder().encode(type), 4);
	out.set(data, 8);
	return out;
}

test("stripImageMetadata removes JPEG EXIF/GPS/XMP/COM and preserves ICC when Orientation is 1", () => {
	const soi = new Uint8Array([0xff, 0xd8]);
	const exif = makeSegment(0xe1, makeExifPayload(1, true));
	const xmp = makeSegment(0xe1, new TextEncoder().encode("http://ns.adobe.com/xap/1.0/\0<xmp/>"));
	const icc = makeSegment(0xe2, new TextEncoder().encode("ICC_PROFILE\0test"));
	const com = makeSegment(0xfe, new TextEncoder().encode("secret comment"));
	const sos = new Uint8Array([0xff, 0xda, 0x00, 0x02, 0xaa, 0xbb, 0xff, 0xd9]);

	const input = concat(soi, exif, xmp, icc, com, sos);
	const cleaned = stripImageMetadata(input, "image/jpeg");

	const text = new TextDecoder("latin1").decode(cleaned);
	expect(text.includes("Exif")).toBe(false);
	expect(text.includes("adobe.com/xap")).toBe(false);
	expect(text.includes("secret comment")).toBe(false);
	expect(text.includes("ICC_PROFILE")).toBe(true);
	expect(cleaned[0]).toBe(0xff);
	expect(cleaned[1]).toBe(0xd8);
});

test("stripImageMetadata preserves minimal Orientation tag only when JPEG Orientation != 1", () => {
	const soi = new Uint8Array([0xff, 0xd8]);
	const exif = makeSegment(0xe1, makeExifPayload(6, true));
	const sos = new Uint8Array([0xff, 0xda, 0x00, 0x02, 0x11, 0xff, 0xd9]);

	const cleaned = stripImageMetadata(concat(soi, exif, sos), "image/jpeg");
	// Minimal orientation APP1 is exactly 36 bytes after SOI; GPS tag 0x8825 must be absent
	expect(cleaned[2]).toBe(0xff);
	expect(cleaned[3]).toBe(0xe1);
	expect(cleaned[2 + 28]).toBe(6);
	let foundGps = false;
	for (let i = 0; i < cleaned.length - 1; i++) {
		if (cleaned[i] === 0x25 && cleaned[i + 1] === 0x88) foundGps = true;
	}
	expect(foundGps).toBe(false);
});

test("stripImageMetadata removes PNG eXIf/tEXt/iTXt/zTXt chunks and preserves IHDR/iCCP/IDAT/IEND", () => {
	const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
	const ihdr = makePngChunk("IHDR", new Uint8Array(13));
	const iccp = makePngChunk("iCCP", new Uint8Array([1, 2, 3]));
	const exif = makePngChunk("eXIf", new Uint8Array([4, 5, 6]));
	const itxt = makePngChunk("iTXt", new TextEncoder().encode("XML:com.adobe.xmp"));
	const idat = makePngChunk("IDAT", new Uint8Array([7, 8]));
	const iend = makePngChunk("IEND", new Uint8Array(0));

	const cleaned = stripImageMetadata(concat(sig, ihdr, iccp, exif, itxt, idat, iend), "image/png");
	const text = new TextDecoder("latin1").decode(cleaned);
	expect(text.includes("IHDR")).toBe(true);
	expect(text.includes("iCCP")).toBe(true);
	expect(text.includes("IDAT")).toBe(true);
	expect(text.includes("IEND")).toBe(true);
	expect(text.includes("eXIf")).toBe(false);
	expect(text.includes("iTXt")).toBe(false);
});

test("uploadArtworkMedia writes stripped bytes to R2", async () => {
	const soi = new Uint8Array([0xff, 0xd8]);
	const exif = makeSegment(0xe1, makeExifPayload(1, true));
	const sos = new Uint8Array([0xff, 0xda, 0x00, 0x02, 0x42, 0xff, 0xd9]);
	const file = new File([concat(soi, exif, sos)], "photo.jpg", { type: "image/jpeg" });

	let stored: Uint8Array | null = null;
	const mockBucket = {
		put: async (_key: string, value: Uint8Array) => {
			stored = value;
			return { key: _key };
		},
	} as unknown as R2Bucket;

	await uploadArtworkMedia(mockBucket, [file]);
	expect(stored).not.toBeNull();
	expect(new TextDecoder("latin1").decode(stored!)).not.toContain("Exif");
});

function makeWebpChunk(fourcc: string, payload: Uint8Array): Uint8Array {
	const pad = payload.byteLength & 1;
	const out = new Uint8Array(8 + payload.byteLength + pad);
	const view = new DataView(out.buffer);
	out.set(new TextEncoder().encode(fourcc), 0);
	view.setUint32(4, payload.byteLength, true);
	out.set(payload, 8);
	return out;
}

function makeWebp(chunks: Uint8Array[]): Uint8Array {
	const body = concat(...chunks);
	const header = new Uint8Array(12);
	const view = new DataView(header.buffer);
	header.set(new TextEncoder().encode("RIFF"), 0);
	view.setUint32(4, 4 + body.byteLength, true);
	header.set(new TextEncoder().encode("WEBP"), 8);
	return concat(header, body);
}

test("stripImageMetadata fails closed on malformed JPEG and PNG lengths or truncated containers", () => {
	// JPEG with segment length < 2
	const badLenSmall = new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 0x00, 0x01, 0xff, 0xd9]);
	expect(() => stripImageMetadata(badLenSmall, "image/jpeg")).toThrow(MediaValidationError);

	// JPEG with segment length extending past EOF
	const badLenOverflow = new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 0x01, 0x00, 0x45, 0x78]);
	expect(() => stripImageMetadata(badLenOverflow, "image/jpeg")).toThrow(MediaValidationError);

	// JPEG missing EOI
	const missingEoi = new Uint8Array([0xff, 0xd8, 0xff, 0xda, 0x00, 0x02, 0x11, 0x22]);
	expect(() => stripImageMetadata(missingEoi, "image/jpeg")).toThrow(MediaValidationError);

	// PNG with chunk length past EOF
	const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
	const truncatedPng = concat(sig, new Uint8Array([0x00, 0x00, 0x00, 0x50, 0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x00]));
	expect(() => stripImageMetadata(truncatedPng, "image/png")).toThrow(MediaValidationError);

	// PNG missing IEND
	const noIendPng = concat(sig, makePngChunk("IHDR", new Uint8Array(13)));
	expect(() => stripImageMetadata(noIendPng, "image/png")).toThrow(MediaValidationError);
});

test("stripImageMetadata parses multi-scan JPEG with stuffed 0xFF and restart markers, strips post-scan metadata and trailing bytes after EOI", () => {
	const soi = new Uint8Array([0xff, 0xd8]);
	// First scan with byte-stuffed 0xFF 0x00 and restart marker 0xFF 0xD0 inside entropy data
	const scan1Header = new Uint8Array([0xff, 0xda, 0x00, 0x02]);
	const scan1Data = new Uint8Array([0x12, 0xff, 0x00, 0x34, 0xff, 0xd0, 0x56]);
	// Post-scan APP1 (XMP), APP13 (IPTC), and COM between scan 1 and scan 2
	const postApp1 = makeSegment(0xe1, new TextEncoder().encode("http://ns.adobe.com/xap/1.0/\0<secret-post-scan/>"));
	const postApp13 = makeSegment(0xed, new TextEncoder().encode("Photoshop 3.0\0IPTC_SECRET"));
	const postCom = makeSegment(0xfe, new TextEncoder().encode("post-scan-comment"));
	// Second scan (progressive frame)
	const scan2Header = new Uint8Array([0xff, 0xda, 0x00, 0x02]);
	const scan2Data = new Uint8Array([0xaa, 0xff, 0xd1, 0xbb]);
	const eoi = new Uint8Array([0xff, 0xd9]);
	const trailing = new TextEncoder().encode("TRAILING_EXIF_LEAK_AFTER_EOI");

	const input = concat(soi, scan1Header, scan1Data, postApp1, postApp13, postCom, scan2Header, scan2Data, eoi, trailing);
	const cleaned = stripImageMetadata(input, "image/jpeg");

	const text = new TextDecoder("latin1").decode(cleaned);
	expect(text).not.toContain("secret-post-scan");
	expect(text).not.toContain("IPTC_SECRET");
	expect(text).not.toContain("post-scan-comment");
	expect(text).not.toContain("TRAILING_EXIF_LEAK_AFTER_EOI");
	// Ends cleanly at EOI
	expect(cleaned[cleaned.length - 2]).toBe(0xff);
	expect(cleaned[cleaned.length - 1]).toBe(0xd9);
	// Both scan payloads remain intact
	const expected = concat(soi, scan1Header, scan1Data, scan2Header, scan2Data, eoi);
	expect(cleaned).toEqual(expected);
});

test("stripImageMetadata strips EXIF and XMP from WebP, clears VP8X flags, updates RIFF size, and fails closed on malformed RIFF", () => {
	const vp8xPayload = new Uint8Array(10);
	// Flags: ICC (0x20) | Alpha (0x10) | EXIF (0x08) | XMP (0x04) = 0x3c
	vp8xPayload[0] = 0x3c;
	const vp8x = makeWebpChunk("VP8X", vp8xPayload);
	const iccp = makeWebpChunk("ICCP", new Uint8Array([1, 2, 3, 4]));
	const vp8 = makeWebpChunk("VP8 ", new Uint8Array([0x9d, 0x01, 0x2a, 0x01, 0x00]));
	const exif = makeWebpChunk("EXIF", new TextEncoder().encode("Exif\0\0GPS_SECRET"));
	const xmp = makeWebpChunk("XMP ", new TextEncoder().encode("<xmp>SECRET_XMP</xmp>"));

	const input = makeWebp([vp8x, iccp, vp8, exif, xmp]);
	const cleaned = stripImageMetadata(input, "image/webp");

	const text = new TextDecoder("latin1").decode(cleaned);
	expect(text).not.toContain("GPS_SECRET");
	expect(text).not.toContain("SECRET_XMP");
	expect(text).toContain("VP8X");
	expect(text).toContain("ICCP");
	expect(text).toContain("VP8 ");

	// RIFF size header matches new payload length (total - 8)
	const view = new DataView(cleaned.buffer, cleaned.byteOffset, cleaned.byteLength);
	expect(view.getUint32(4, true)).toBe(cleaned.byteLength - 8);
	// VP8X flags have EXIF (0x08) and XMP (0x04) cleared, keeping ICC (0x20) | Alpha (0x10) = 0x30
	expect(cleaned[12 + 8]).toBe(0x30);

	// Malformed RIFF size fails closed
	const badRiff = new Uint8Array(input);
	new DataView(badRiff.buffer).setUint32(4, 99999, true);
	expect(() => stripImageMetadata(badRiff, "image/webp")).toThrow(MediaValidationError);

	// Truncated WebP chunk fails closed
	const badChunk = new Uint8Array(24);
	badChunk.set(new TextEncoder().encode("RIFF"), 0);
	new DataView(badChunk.buffer).setUint32(4, 16, true);
	badChunk.set(new TextEncoder().encode("WEBP"), 8);
	badChunk.set(new TextEncoder().encode("EXIF"), 12);
	new DataView(badChunk.buffer).setUint32(16, 100, true);
	expect(() => stripImageMetadata(badChunk, "image/webp")).toThrow(MediaValidationError);
});
