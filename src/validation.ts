import { HttpError } from "./errors";

export const DEFAULT_IMAGE_BASE_URL = "https://cdn.shopify.com/s/files/1/0457/6926/1213/";
export const DEFAULT_ALLOWED_HOSTS = ["cdn.shopify.com"] as const;
export const MAX_DIMENSION = 4096;
export const MAX_TRIM_PX = 4096;

const FIT_VALUES = new Set<NonNullable<ImageTransform["fit"]>>([
  "scale-down",
  "contain",
  "pad",
  "squeeze",
  "cover",
  "crop",
]);

const NAMED_GRAVITIES = new Set<Extract<ImageTransform["gravity"], string>>([
  "auto",
  "face",
  "left",
  "right",
  "top",
  "bottom",
  "center",
  "entropy",
]);

export type RequestedFormat = "auto" | "avif" | "webp" | "jpeg" | "png";
export type ResolvedOutputFormat = Extract<
  ImageOutputOptions["format"],
  "image/avif" | "image/webp" | "image/jpeg" | "image/png" | "image/gif"
>;

const FORMAT_MAP: Record<Exclude<RequestedFormat, "auto">, ResolvedOutputFormat> = {
  avif: "image/avif",
  webp: "image/webp",
  jpeg: "image/jpeg",
  png: "image/png",
};

const PRESERVABLE_SOURCE_FORMATS = new Set<string>([
  "image/avif",
  "image/webp",
  "image/jpeg",
  "image/png",
  "image/gif",
]);

const COLOR_PATTERN =
  /^(#[0-9a-fA-F]{3,8}|[a-zA-Z]{1,32}|rgba?\(\s*\d{1,3}%?\s*,\s*\d{1,3}%?\s*,\s*\d{1,3}%?\s*(,\s*(0|1|0?\.\d+|\d{1,3}%)\s*)?\))$/;

export interface ParsedTransformParams {
  trim?: ImageTransform["trim"];
  /**
   * Resize options. When `height` is set without `width`, it is treated as a
   * minimum height: sources already at/above that height are left unresized;
   * shorter sources are enlarged to that height with aspect ratio preserved.
   */
  resize: Omit<ImageTransform, "trim">;
  format: RequestedFormat;
  quality?: number;
  background?: string;
  anim?: boolean;
  /**
   * When true, pad the image to a square using max(source width, source height).
   * Incompatible with explicit width/height.
   */
  square?: boolean;
  /** Optional cache-busting token forwarded to the upstream image URL as `?v=`. */
  v?: string;
}

export function parseImageBaseUrl(raw: string | undefined): URL {
  const value = raw?.trim() || DEFAULT_IMAGE_BASE_URL;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new HttpError(500, "Invalid IMAGE_BASE_URL configuration");
  }

  if (parsed.protocol !== "https:") {
    throw new HttpError(500, "IMAGE_BASE_URL must use https");
  }

  if (parsed.username !== "" || parsed.password !== "") {
    throw new HttpError(500, "IMAGE_BASE_URL must not include credentials");
  }

  if (parsed.port !== "") {
    throw new HttpError(500, "IMAGE_BASE_URL must not specify a custom port");
  }

  if (parsed.search !== "" || parsed.hash !== "") {
    throw new HttpError(500, "IMAGE_BASE_URL must not include query parameters or fragments");
  }

  if (!parsed.pathname.endsWith("/")) {
    parsed.pathname = `${parsed.pathname}/`;
  }

  return parsed;
}

const SHOPIFY_ASSET_ROOTS = new Set(["products", "files"]);

export function resolvePathSourceUrl(pathname: string, baseUrl: URL): URL {
  const relativePath = pathname.startsWith("/") ? pathname.slice(1) : pathname;
  if (relativePath === "" || relativePath.startsWith("/") || relativePath.endsWith("/")) {
    throw new HttpError(400, "Invalid image path");
  }

  for (const segment of relativePath.split("/")) {
    if (segment === "") {
      throw new HttpError(400, "Invalid image path");
    }
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      throw new HttpError(400, "Invalid image path encoding");
    }
    if (
      decoded === "." ||
      decoded === ".." ||
      decoded.includes("/") ||
      decoded.includes("\\") ||
      decoded.includes("\0")
    ) {
      throw new HttpError(400, "Invalid image path");
    }
  }

  let resolved: URL;
  try {
    resolved = new URL(relativePath, baseUrl);
  } catch {
    throw new HttpError(400, "Invalid image path");
  }

  if (
    resolved.origin !== baseUrl.origin ||
    resolved.username !== "" ||
    resolved.password !== "" ||
    resolved.search !== "" ||
    resolved.hash !== "" ||
    !resolved.pathname.startsWith(baseUrl.pathname) ||
    resolved.pathname.length <= baseUrl.pathname.length
  ) {
    throw new HttpError(400, "Invalid image path");
  }

  return resolved;
}

/**
 * Resolves a request pathname to one or more upstream source URLs.
 *
 * Paths already under `products/` or `files/` resolve as-is. Bare paths
 * (e.g. `/shirt.jpg`) try `products/` first, then `files/`.
 */
export function resolvePathSourceCandidates(pathname: string, baseUrl: URL): URL[] {
  const relativePath = pathname.startsWith("/") ? pathname.slice(1) : pathname;
  const firstSegment = relativePath.split("/")[0] ?? "";

  let decodedFirst: string;
  try {
    decodedFirst = decodeURIComponent(firstSegment);
  } catch {
    throw new HttpError(400, "Invalid image path encoding");
  }

  if (SHOPIFY_ASSET_ROOTS.has(decodedFirst)) {
    return [resolvePathSourceUrl(pathname, baseUrl)];
  }

  // Reject bare paths that URL() would treat as absolute (e.g. `http:evil.example/a.png`)
  // before we prefix them with products/ or files/.
  try {
    const bare = new URL(relativePath, baseUrl);
    if (bare.origin !== baseUrl.origin) {
      throw new HttpError(400, "Invalid image path");
    }
  } catch (error) {
    if (error instanceof HttpError) {
      throw error;
    }
    throw new HttpError(400, "Invalid image path");
  }

  return [
    resolvePathSourceUrl(`/products/${relativePath}`, baseUrl),
    resolvePathSourceUrl(`/files/${relativePath}`, baseUrl),
  ];
}

export function parseAllowedHosts(raw: string | undefined): Set<string> {
  if (!raw || raw.trim() === "") {
    return new Set(DEFAULT_ALLOWED_HOSTS);
  }
  const hosts = raw
    .split(",")
    .map((host) => host.trim().toLowerCase())
    .filter((host) => host.length > 0);
  return new Set(hosts.length > 0 ? hosts : DEFAULT_ALLOWED_HOSTS);
}

export function validateSourceUrl(rawUrl: string | null, allowedHosts: Set<string>): URL {
  if (!rawUrl || rawUrl.trim() === "") {
    throw new HttpError(400, "Missing required query parameter: url");
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new HttpError(400, "Invalid url query parameter");
  }

  if (parsed.protocol !== "https:") {
    throw new HttpError(400, "Source URL must use https");
  }

  if (parsed.username !== "" || parsed.password !== "") {
    throw new HttpError(400, "Source URL must not include credentials");
  }

  if (parsed.port !== "") {
    throw new HttpError(400, "Source URL must not specify a custom port");
  }

  const hostname = parsed.hostname.toLowerCase();
  if (!allowedHosts.has(hostname)) {
    throw new HttpError(403, `Host not allowed: ${hostname}`);
  }

  return parsed;
}

function parseIntInRange(
  raw: string | null,
  name: string,
  min: number,
  max: number,
): number | undefined {
  if (raw === null || raw === "") {
    return undefined;
  }
  if (!/^\d+$/.test(raw)) {
    throw new HttpError(400, `Parameter "${name}" must be an integer between ${min} and ${max}`);
  }
  const value = Number.parseInt(raw, 10);
  if (value < min || value > max) {
    throw new HttpError(400, `Parameter "${name}" must be between ${min} and ${max}`);
  }
  return value;
}

function parseFit(raw: string | null): ImageTransform["fit"] | undefined {
  if (raw === null || raw === "") {
    return undefined;
  }
  const normalized = raw.toLowerCase() as NonNullable<ImageTransform["fit"]>;
  if (!FIT_VALUES.has(normalized)) {
    throw new HttpError(400, `Invalid "fit" value. Allowed: ${[...FIT_VALUES].join(", ")}`);
  }
  return normalized;
}

function parseGravity(raw: string | null): ImageTransform["gravity"] | undefined {
  if (raw === null || raw === "") {
    return undefined;
  }
  const normalized = raw.toLowerCase();
  if (NAMED_GRAVITIES.has(normalized as Extract<ImageTransform["gravity"], string>)) {
    return normalized as Extract<ImageTransform["gravity"], string>;
  }

  const parts = normalized.split(",");
  if (parts.length === 2) {
    const x = Number(parts[0]);
    const y = Number(parts[1]);
    if (
      parts[0] !== "" &&
      parts[1] !== "" &&
      Number.isFinite(x) &&
      Number.isFinite(y) &&
      x >= 0 &&
      x <= 1 &&
      y >= 0 &&
      y <= 1
    ) {
      return { x, y, mode: "remainder" };
    }
  }

  throw new HttpError(
    400,
    `Invalid "gravity" value. Use one of (${[...NAMED_GRAVITIES].join(", ")}) or "x,y" coordinates between 0 and 1`,
  );
}

function parseTrim(raw: string | null): ImageTransform["trim"] | undefined {
  if (raw === null || raw === "") {
    return undefined;
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === "border") {
    return "border";
  }

  const parts = normalized.split(",");
  if (parts.length !== 4 || !parts.every((part) => /^\d+$/.test(part))) {
    throw new HttpError(
      400,
      'Invalid "trim" value. Use "border" or "top,right,bottom,left" pixel integers',
    );
  }

  const [top, right, bottom, left] = parts.map((part) => Number.parseInt(part, 10)) as [
    number,
    number,
    number,
    number,
  ];
  if ([top, right, bottom, left].some((value) => value > MAX_TRIM_PX)) {
    throw new HttpError(400, `Parameter "trim" values must be at most ${MAX_TRIM_PX} pixels`);
  }

  return { top, right, bottom, left };
}

function parseFormat(raw: string | null): RequestedFormat {
  if (raw === null || raw === "") {
    return "auto";
  }
  const normalized = raw.toLowerCase();
  if (normalized === "jpg") {
    return "jpeg";
  }
  if (normalized === "auto" || normalized in FORMAT_MAP) {
    return normalized as RequestedFormat;
  }
  throw new HttpError(400, 'Invalid "format" value. Allowed: auto, avif, webp, jpeg, png');
}

function parseBackground(raw: string | null): string | undefined {
  if (raw === null || raw === "") {
    return undefined;
  }
  const trimmed = raw.trim();
  if (!COLOR_PATTERN.test(trimmed)) {
    throw new HttpError(400, 'Invalid "background" color value');
  }
  return trimmed;
}

function parseAnim(raw: string | null): boolean | undefined {
  if (raw === null || raw === "") {
    return undefined;
  }
  const normalized = raw.toLowerCase();
  if (normalized === "true") {
    return true;
  }
  if (normalized === "false") {
    return false;
  }
  throw new HttpError(400, 'Parameter "anim" must be "true" or "false"');
}

function parseSquare(raw: string | null): boolean | undefined {
  if (raw === null || raw === "") {
    return undefined;
  }
  const normalized = raw.toLowerCase();
  if (normalized === "1" || normalized === "true") {
    return true;
  }
  if (normalized === "0" || normalized === "false") {
    return false;
  }
  throw new HttpError(400, 'Parameter "square" must be "1", "0", "true", or "false"');
}

function parseCacheBustVersion(raw: string | null): string | undefined {
  if (raw === null || raw === "") {
    return undefined;
  }
  // Shopify uses numeric asset versions (e.g. unix timestamps); allow a small safe charset.
  if (!/^[A-Za-z0-9._-]{1,128}$/.test(raw)) {
    throw new HttpError(
      400,
      'Invalid "v" value. Use 1-128 characters from A-Z, a-z, 0-9, ".", "_", or "-"',
    );
  }
  return raw;
}

export function applyCacheBustVersion(sourceUrl: URL, v: string | undefined): URL {
  if (v === undefined) {
    return sourceUrl;
  }
  const withVersion = new URL(sourceUrl.toString());
  withVersion.searchParams.set("v", v);
  return withVersion;
}

export function parseTransformParams(searchParams: URLSearchParams): ParsedTransformParams {
  const width = parseIntInRange(searchParams.get("width"), "width", 1, MAX_DIMENSION);
  const height = parseIntInRange(searchParams.get("height"), "height", 1, MAX_DIMENSION);
  const fit = parseFit(searchParams.get("fit"));
  const gravity = parseGravity(searchParams.get("gravity"));
  const trim = parseTrim(searchParams.get("trim"));
  const background = parseBackground(searchParams.get("background"));
  const format = parseFormat(searchParams.get("format"));
  const quality = parseIntInRange(searchParams.get("quality"), "quality", 1, 100);
  const anim = parseAnim(searchParams.get("anim"));
  const square = parseSquare(searchParams.get("square"));
  const v = parseCacheBustVersion(searchParams.get("v"));

  if (square && (width !== undefined || height !== undefined)) {
    throw new HttpError(400, 'Parameter "square" cannot be combined with "width" or "height"');
  }

  const resize: Omit<ImageTransform, "trim"> = {};
  if (width !== undefined) resize.width = width;
  if (height !== undefined) resize.height = height;
  if (fit !== undefined) resize.fit = fit;
  if (gravity !== undefined) resize.gravity = gravity;
  if (background !== undefined && fit === "pad") resize.background = background;

  return {
    trim,
    resize,
    format,
    quality,
    background,
    anim,
    square: square || undefined,
    v,
  };
}

function acceptsMimeType(acceptHeader: string | null, mimeType: string): boolean {
  if (!acceptHeader) {
    return false;
  }
  const target = mimeType.toLowerCase();
  for (const part of acceptHeader.split(",")) {
    const [mediaRange, ...params] = part.split(";").map((segment) => segment.trim().toLowerCase());
    if (mediaRange !== target) {
      continue;
    }
    const qParam = params.find((param) => param.startsWith("q="));
    if (!qParam) {
      return true;
    }
    const qValue = Number(qParam.slice(2));
    return Number.isFinite(qValue) && qValue > 0;
  }
  return false;
}

export function resolveOutputFormat(
  requested: RequestedFormat,
  acceptHeader: string | null,
  sourceContentType: string,
): ResolvedOutputFormat {
  if (requested !== "auto") {
    return FORMAT_MAP[requested];
  }
  if (acceptsMimeType(acceptHeader, "image/avif")) {
    return "image/avif";
  }
  if (acceptsMimeType(acceptHeader, "image/webp")) {
    return "image/webp";
  }
  const normalizedSource = sourceContentType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (PRESERVABLE_SOURCE_FORMATS.has(normalizedSource)) {
    return normalizedSource as ResolvedOutputFormat;
  }
  return "image/jpeg";
}
