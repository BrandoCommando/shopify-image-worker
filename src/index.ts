import { HttpError, jsonResponse } from "./errors";
import { fetchSourceImage } from "./fetch-image";
import { transformImage } from "./transform";
import {
  applyCacheBustVersion,
  parseAllowedHosts,
  parseImageBaseUrl,
  parseTransformParams,
  resolveOutputFormat,
  resolvePathSourceUrl,
  validateSourceUrl,
} from "./validation";

const DEFAULT_CACHE_CONTROL = "public, max-age=86400, stale-while-revalidate=604800";

export interface WorkerEnv {
  IMAGES: ImagesBinding;
  IMAGE_BASE_URL?: string;
  ALLOWED_HOSTS?: string;
  CACHE_CONTROL?: string;
}

function isImagesError(error: unknown): error is ImagesError {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof (error as { code: unknown }).code === "number"
  );
}

function mapImagesError(error: ImagesError): HttpError {
  if (error.code === 9401 || error.code === 9406) {
    return new HttpError(400, `Invalid image transformation request (code ${error.code})`, {
      cause: error,
    });
  }
  if (error.code === 9412) {
    return new HttpError(422, "Source file could not be decoded as a supported image", {
      cause: error,
    });
  }
  if (error.code === 9413) {
    return new HttpError(413, "Source image exceeds Cloudflare Images size limit", { cause: error });
  }
  return new HttpError(502, `Image transformation failed (code ${error.code})`, { cause: error });
}

export async function handleRequest(request: Request, env: WorkerEnv): Promise<Response> {
  const url = new URL(request.url);

  if (url.pathname === "/health") {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return jsonResponse({ error: "Method not allowed" }, 405, { Allow: "GET, HEAD" });
    }
    if (request.method === "HEAD") {
      return new Response(null, {
        status: 200,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "X-Content-Type-Options": "nosniff",
        },
      });
    }
    return jsonResponse({ status: "ok" });
  }

  if (request.method !== "GET" && request.method !== "HEAD") {
    return jsonResponse({ error: "Method not allowed" }, 405, { Allow: "GET, HEAD" });
  }

  try {
    const allowedHosts = parseAllowedHosts(env.ALLOWED_HOSTS);
    let sourceUrl: URL;
    let fetchAllowedHosts = allowedHosts;

    if (url.pathname === "/") {
      const rawUrl = url.searchParams.get("url");
      if (!rawUrl || rawUrl.trim() === "") {
        throw new HttpError(400, "Missing image path or url query parameter");
      }
      sourceUrl = validateSourceUrl(rawUrl, allowedHosts);
    } else {
      const baseUrl = parseImageBaseUrl(env.IMAGE_BASE_URL);
      fetchAllowedHosts = new Set(allowedHosts);
      fetchAllowedHosts.add(baseUrl.hostname.toLowerCase());
      sourceUrl = validateSourceUrl(
        resolvePathSourceUrl(url.pathname, baseUrl).toString(),
        fetchAllowedHosts,
      );
    }

    const params = parseTransformParams(url.searchParams);
    sourceUrl = applyCacheBustVersion(sourceUrl, params.v);

    const downloaded = await fetchSourceImage(sourceUrl, fetchAllowedHosts);
    const outputFormat = resolveOutputFormat(
      params.format,
      request.headers.get("Accept"),
      downloaded.contentType,
    );

    let result: ImageTransformationResult;
    try {
      result = await transformImage(env.IMAGES, downloaded.body, params, outputFormat);
    } catch (error) {
      if (error instanceof HttpError) {
        throw error;
      }
      if (isImagesError(error)) {
        throw mapImagesError(error);
      }
      throw new HttpError(502, "Image transformation failed", { cause: error });
    }

    const headers = new Headers({
      "Cache-Control": env.CACHE_CONTROL?.trim() || DEFAULT_CACHE_CONTROL,
      "X-Content-Type-Options": "nosniff",
      "Access-Control-Allow-Origin": "*",
    });
    if (params.format === "auto") {
      headers.append("Vary", "Accept");
    }

    const response = result.response({ headers });
    if (request.method === "HEAD") {
      await response.body?.cancel();
      return new Response(null, { status: response.status, headers: response.headers });
    }

    return response;
  } catch (error) {
    if (error instanceof HttpError) {
      return jsonResponse({ error: error.message }, error.status);
    }
    console.error("Unhandled worker error:", error);
    return jsonResponse({ error: "Internal server error" }, 500);
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    return handleRequest(request, env);
  },
} satisfies ExportedHandler<Env>;
