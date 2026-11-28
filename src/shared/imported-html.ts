import { z } from 'zod';

export const IMPORTED_HTML_SANITIZER_VERSION = 'html-email-v1';
export const IMPORTED_HTML_SOURCE_BYTES = 2 * 1024 * 1024;
export const IMPORTED_HTML_CANONICAL_BYTES = 256 * 1024;
export const IMPORTED_HTML_TEXT_BYTES = 128 * 1024;
export const IMPORTED_HTML_IMPORT_ENVELOPE_BYTES = 16 * 1024 * 1024;
export const IMPORTED_HTML_CAMPAIGN_ENVELOPE_BYTES = 2 * 1024 * 1024;
export const IMPORTED_HTML_MAX_IMAGES = 6;

export const IMPORTED_HTML_ASSET_MARKER_PREFIX = 'flockletter-asset:';
export const IMPORTED_HTML_UNSUBSCRIBE_MARKER = 'flockletter-unsubscribe:slot';
export const IMPORTED_HTML_UNSUBSCRIBE_TEXT_MARKER = '[[FLOCKLETTER_UNSUBSCRIBE_SLOT]]';
export const IMPORTED_HTML_UNSUBSCRIBE_PREVIEW_HREF = '#unsubscribe-preview';

const encoder = new TextEncoder();
export const utf8ByteLength = (value: string) => encoder.encode(value).length;

export const importedHtmlFilenameSchema = z
  .string()
  .trim()
  .min(1, 'Supply the HTML filename.')
  .max(240, 'Use a filename of 240 characters or fewer.')
  .refine(
    (name) =>
      !/[\\/:\p{Cc}\p{Cs}]/u.test(name) &&
      name !== '.' &&
      name !== '..' &&
      !name.includes('..') &&
      /\.html?$/i.test(name),
    'Choose an .html or .htm filename without path separators or control characters.',
  );

export const importedHtmlAssetSchema = z
  .object({
    marker: z
      .string()
      .regex(/^flockletter-asset:img-[1-9][0-9]*$/, 'Use a server-owned image marker.'),
    assetId: z.uuid(),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();

export const importedHtmlSchema = z
  .object({
    version: z.literal(1),
    html: z
      .string()
      .min(1)
      .refine(
        (value) => utf8ByteLength(value) <= IMPORTED_HTML_CANONICAL_BYTES,
        'Canonical imported HTML exceeds 256 KiB.',
      ),
    text: z
      .string()
      .min(1)
      .refine(
        (value) => utf8ByteLength(value) <= IMPORTED_HTML_TEXT_BYTES,
        'Generated plain text exceeds 128 KiB.',
      ),
    assets: z
      .array(importedHtmlAssetSchema)
      .max(IMPORTED_HTML_MAX_IMAGES)
      .refine(
        (items) => new Set(items.map((item) => item.marker)).size === items.length,
        'Each image marker must be unique.',
      )
      .refine(
        (items) => new Set(items.map((item) => item.assetId)).size === items.length,
        'Each imported image asset must appear once.',
      ),
    sanitizerVersion: z.string().min(1).max(64),
    originalFilename: importedHtmlFilenameSchema,
    originalSha256: z.string().regex(/^[a-f0-9]{64}$/),
    unsubscribeSlot: z.enum(['inline', 'append']).optional(),
  })
  .strict();

export type ImportedHtmlAsset = z.infer<typeof importedHtmlAssetSchema>;
export type ImportedHtmlDocument = z.infer<typeof importedHtmlSchema>;

export function importedHtmlAssetIds(doc: ImportedHtmlDocument): string[] {
  return doc.assets.map((asset) => asset.assetId);
}

export function importedHtmlProblem(doc: ImportedHtmlDocument): string | null {
  if (doc.version !== 1) return 'This saved HTML draft version is unsupported.';
  if (utf8ByteLength(doc.html) > IMPORTED_HTML_CANONICAL_BYTES)
    return 'Canonical imported HTML exceeds 256 KiB.';
  if (utf8ByteLength(doc.text) > IMPORTED_HTML_TEXT_BYTES)
    return 'Generated plain text exceeds 128 KiB.';
  return null;
}
