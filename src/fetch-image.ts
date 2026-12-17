import { HttpError } from "./errors";
import { validateSourceUrl } from "./validation";

export const MAX_IMAGE_BYTES = 20 * 1024 * 1024; // Cloudflare Images binding limit (20 MB)
const FETCH_TIMEOUT_MS = 15_000;
const MAX_REDIRECTS = 3;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

const ALLOWED_INPUT_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
  "image/avif",
]);

export interface DownloadedImage {
  body: ReadableStream<Uint8Array>;
  contentType: string;
}

async function discardBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // Ignore cancellation errors on error paths.
  }
}

/**
 * Tries each candidate URL in order. On 404/410, continues to the next
 * candidate; any other error fails immediately.
 */
export async function fetchSourceImageWithFallback(
  candidates: URL[],
  allowedHosts: Set<string>,
): Promise<DownloadedImage> {
  if (candidates.length === 0) {
    throw new HttpError(400, "Invalid image path");
  }

  let lastNotFound: HttpError | undefined;
  for (let i = 0; i < candidates.length; i++) {
    try {
      return await fetchSourceImage(candidates[i]!, allowedHosts);
    } catch (error) {
      if (
        error instanceof HttpError &&
        error.status === 404 &&
        i < candidates.length - 1
      ) {
        lastNotFound = error;
        continue;
      }
      throw error;
    }
  }

  throw lastNotFound ?? new HttpError(404, "Source image not found");
}

export async function fetchSourceImage(
  initialUrl: URL,
  allowedHosts: Set<string>,
): Promise<DownloadedImage> {
  let currentUrl = initialUrl;

  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
    let response: Response;
    try {
      response = await fetch(currentUrl.toString(), {
        method: "GET",
        redirect: "manual",
        headers: {
          Accept: "image/png,image/jpeg,image/webp,image/gif,*/*;q=0.8",
        },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        cf: {
          cacheEverything: true,
          cacheTtlByStatus: { "200-299": 3600, "404": 60 },
        },
      });
    } catch (error) {
      if (
        typeof error === "object" &&
        error !== null &&
        "name" in error &&
        (error.name === "TimeoutError" || error.name === "AbortError")
      ) {
        throw new HttpError(504, "Timed out downloading image from origin", { cause: error });
      }
      throw new HttpError(502, "Failed to download image from origin", { cause: error });
    }

    if (REDIRECT_STATUSES.has(response.status)) {
      const location = response.headers.get("Location");
      await discardBody(response);

      if (!location) {
        throw new HttpError(502, "Origin returned redirect without Location header");
      }
      if (redirects === MAX_REDIRECTS) {
        throw new HttpError(502, "Origin returned too many redirects");
      }

      let nextRawUrl: string;
      try {
        nextRawUrl = new URL(location, currentUrl).toString();
      } catch {
        throw new HttpError(502, "Origin returned invalid redirect URL");
      }
      currentUrl = validateSourceUrl(nextRawUrl, allowedHosts);
      continue;
    }

    if (!response.ok) {
      await discardBody(response);
      if (response.status === 404 || response.status === 410) {
        throw new HttpError(404, "Source image not found");
      }
      if (response.status === 429) {
        throw new HttpError(503, "Origin rate-limited the image request");
      }
      throw new HttpError(502, `Origin returned HTTP ${response.status}`);
    }

    const rawContentType = response.headers.get("Content-Type") ?? "";
    const contentType = rawContentType.split(";")[0]?.trim().toLowerCase() ?? "";
    if (!ALLOWED_INPUT_TYPES.has(contentType)) {
      await discardBody(response);
      throw new HttpError(415, `Unsupported source image type: ${contentType || "unknown"}`);
    }

    const contentLengthHeader = response.headers.get("Content-Length");
    if (contentLengthHeader !== null && /^\d+$/.test(contentLengthHeader.trim())) {
      const contentLength = Number.parseInt(contentLengthHeader.trim(), 10);
      if (contentLength > MAX_IMAGE_BYTES) {
        await discardBody(response);
        throw new HttpError(413, `Source image exceeds maximum size of ${MAX_IMAGE_BYTES} bytes`);
      }
    }

    if (!response.body) {
      throw new HttpError(502, "Origin returned an empty response body");
    }

    return { body: response.body, contentType };
  }

  throw new HttpError(502, "Origin returned too many redirects");
}
