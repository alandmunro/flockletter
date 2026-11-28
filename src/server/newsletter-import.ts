import type { z } from "zod";
import { commands, contentSchema, emptyContent } from "../shared/contracts.js";
import {
  convertNewsletter,
  hasPrivateNewsletterReference,
  resolveNewsletterPhotos,
} from "../shared/newsletter-import.js";
import { withStudio } from "../shared/studio-legacy.js";
import { digest } from "./content.js";
import { AppError } from "./errors.js";
import {
  analyzeImportedHtml,
  renderImportedHtmlMarkup,
  type ExtractedHtmlImage,
  type ImportedHtmlWarning,
} from "./imported-html.js";

type ImportRequest = z.infer<
  (typeof commands)["campaign.previewImport"]["schema"]
>;

type HtmlImportRequest = z.infer<
  (typeof commands)["campaign.previewHtmlImport"]["schema"]
>;

export type HtmlImportPhotoSummary = {
  marker: string;
  alt: string;
  mime: string;
  width: number;
  height: number;
  size: number;
  sha256: string;
  placements: number;
  suggestedName: string;
};

export type HtmlImportPreviewResult = {
  digest: string;
  previewHtml: string;
  previewText: string;
  metadata: {
    title: string;
    subject: string;
    preheader: string;
    fromName: string;
    replyTo: string;
  };
  suggestions: {
    title?: string;
    subject?: string;
    preheader?: string;
    replyTo?: string;
  };
  photos: HtmlImportPhotoSummary[];
  photoCount: number;
  placementCount: number;
  tableCount: number;
  canonicalBytes: number;
  sanitizerVersion: string;
  originalFilename: string;
  originalSha256: string;
  warnings: ImportedHtmlWarning[];
  unsubscribe: {
    mode: "inline" | "append";
    notice: string;
  };
};

export async function prepareHtmlNewsletterImport(
  workspace: string,
  request: HtmlImportRequest,
  defaultFromName = "",
): Promise<HtmlImportPreviewResult & { canonicalHtml: string; plainText: string; extractedImages: ExtractedHtmlImage[] }> {
  const analysis = await analyzeImportedHtml({
    source: request.source,
    filename: request.filename,
  });

  const metadata = {
    title: (request.title ?? analysis.suggestions.title ?? "").trim().slice(0, 120),
    subject: (request.subject ?? analysis.suggestions.subject ?? "").trim().slice(0, 150),
    preheader: (request.preheader ?? analysis.suggestions.preheader ?? "").trim().slice(0, 200),
    fromName: (request.fromName ?? defaultFromName).trim().slice(0, 100),
    replyTo: (request.replyTo ?? analysis.suggestions.replyTo ?? "").trim().slice(0, 254),
  };

  if (Object.values(metadata).some(hasPrivateNewsletterReference)) {
    throw new AppError(
      422,
      "unsupported_resource",
      "Remove private or expiring URLs from the newsletter fields.",
    );
  }
  for (const field of ["subject", "fromName", "replyTo"] as const) {
    if (/[\p{Cc}\p{Cs}]/u.test(metadata[field])) {
      throw new AppError(
        422,
        "invalid_newsletter",
        `Use a single line of printable text for ${field}.`,
      );
    }
  }

  const sourcesByMarker = new Map(
    analysis.images.map((img) => [
      img.marker,
      `data:${img.mime};base64,${img.bytes.toString("base64")}`,
    ]),
  );
  const rendered = renderImportedHtmlMarkup({
    canonicalHtml: analysis.canonicalHtml,
    plainText: analysis.plainText,
    unsubscribeSlot: analysis.unsubscribeSlot,
    sourcesByMarker,
    target: "preview",
  });

  const fingerprint = digest(
    JSON.stringify([
      "preserve-html-v1",
      workspace,
      request.brandId,
      request.replace ?? null,
      analysis.originalSha256,
      analysis.originalFilename,
      analysis.sanitizerVersion,
      analysis.canonicalHtml,
      analysis.plainText,
      analysis.unsubscribeSlot,
      analysis.images.map((img) => [
        img.marker,
        img.sha256,
        img.mime,
        img.width,
        img.height,
        img.placements,
      ]),
      metadata,
    ]),
  );

  return {
    digest: fingerprint,
    previewHtml: rendered.html,
    previewText: rendered.text,
    metadata,
    suggestions: analysis.suggestions,
    photos: analysis.images.map((img) => ({
      marker: img.marker,
      alt: img.alt,
      mime: img.mime,
      width: img.width,
      height: img.height,
      size: img.bytes.length,
      sha256: img.sha256,
      placements: img.placements,
      suggestedName: img.suggestedName,
    })),
    photoCount: analysis.images.length,
    placementCount: analysis.placementCount,
    tableCount: analysis.tableCount,
    canonicalBytes: analysis.canonicalBytes,
    sanitizerVersion: analysis.sanitizerVersion,
    originalFilename: analysis.originalFilename,
    originalSha256: analysis.originalSha256,
    warnings: analysis.warnings,
    unsubscribe: {
      mode: analysis.unsubscribeSlot,
      notice: analysis.unsubscribeNotice,
    },
    canonicalHtml: analysis.canonicalHtml,
    plainText: analysis.plainText,
    extractedImages: analysis.images,
  };
}

export function prepareNewsletterImport(
  workspace: string,
  request: ImportRequest,
) {
  try {
    const {
      source,
      format,
      acceptMetadata,
      buttonLinks,
      photoMapping,
      brandId,
      replace,
      title,
      subject,
      preheader,
      fromName,
      replyTo,
    } = request;
    if ([title, subject, preheader, fromName, replyTo].some(hasPrivateNewsletterReference))
      throw Error("Remove private or expiring URLs from the newsletter fields.");
    const conversion = convertNewsletter({
      source,
      format,
      acceptMetadata,
      buttonLinks,
    });
    const document = resolveNewsletterPhotos(conversion.blocks, photoMapping);
    const content = contentSchema.parse(
      withStudio(
        {
          ...emptyContent(),
          title,
          subject,
          preheader,
          fromName,
          replyTo,
        },
        document,
      ),
    );
    // Include the source and review decisions even when two different inputs render alike.
    const fingerprint = digest(
      JSON.stringify([
        workspace,
        brandId,
        replace,
        format,
        source,
        acceptMetadata,
        [...buttonLinks].sort(),
        Object.entries(photoMapping).sort(([a], [b]) => a.localeCompare(b)),
        content,
        conversion.warnings,
      ]),
    );
    return { digest: fingerprint, content, warnings: conversion.warnings };
  } catch (error) {
    throw new AppError(
      422,
      "invalid_newsletter",
      error instanceof Error
        ? error.message
        : "Review the newsletter and its mapped photos.",
    );
  }
}
