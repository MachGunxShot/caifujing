import { strFromU8, strToU8, unzlibSync, zlibSync } from 'fflate';

// Review archives grew to several megabytes of UTF-16 text and filled the whole
// localStorage quota. Store them as zlib-compressed UTF-8 + base64 instead.
// Plain JSON is still accepted so existing archives migrate transparently.
export const COMPRESSED_ARCHIVE_PREFIX = 'fflate-zlib-b64:v1:';

export function isCompressedArchive(raw: string): boolean {
  return raw.startsWith(COMPRESSED_ARCHIVE_PREFIX);
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  }
  return btoa(binary);
}

function base64ToBytes(text: string): Uint8Array {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function encodeArchiveJson(json: string): string {
  return COMPRESSED_ARCHIVE_PREFIX + bytesToBase64(zlibSync(strToU8(json), { level: 6 }));
}

export function decodeArchiveJson(raw: string): string {
  if (!isCompressedArchive(raw)) return raw;
  const payload = raw.slice(COMPRESSED_ARCHIVE_PREFIX.length);
  return strFromU8(unzlibSync(base64ToBytes(payload)));
}
