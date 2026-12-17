import { afterEach, describe, expect, it, vi } from "vitest";
import { handleRequest, type WorkerEnv } from "../src/index";
import { MAX_IMAGE_BYTES } from "../src/fetch-image";

const SAMPLE_SHOPIFY_URL = "https://cdn.shopify.com/s/files/1/0000/0001/files/shirt.png";
const DEFAULT_BASE_URL = "https://cdn.shopify.com/s/files/1/0457/6926/1213/";
const FAKE_IMAGE_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const FAKE_OUTPUT_BYTES = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00]);

interface RecordedCalls {
  inputCount: number;
  infoCount: number;
  transforms: ImageTransform[];
  outputs: ImageOutputOptions[];
}

function createMockImages(
  options: {
    outputError?: Error;
    info?: ImageInfoResponse;
    infoError?: Error;
  } = {},
): { images: ImagesBinding; calls: RecordedCalls } {
  const calls: RecordedCalls = { inputCount: 0, infoCount: 0, transforms: [], outputs: [] };

  const transformer: ImageTransformer = {
    transform(transform) {
      calls.transforms.push(transform);
      return transformer;
    },
    draw() {
      return transformer;
    },
    async output(outputOptions) {
      calls.outputs.push(outputOptions);
      if (options.outputError) {
        throw options.outputError;
      }
      const result: ImageTransformationResult = {
        contentType: () => outputOptions.format,
        image: () =>
          new ReadableStream({
            start(controller) {
              controller.enqueue(FAKE_OUTPUT_BYTES);
              controller.close();
            },
          }),
        response(responseOptions) {
          const headers = new Headers(responseOptions?.headers);
          headers.set("Content-Type", outputOptions.format);
          return new Response(FAKE_OUTPUT_BYTES, { status: 200, headers });
        },
      };
      return result;
    },
  };

  const images = {
    input() {
      calls.inputCount += 1;
      return transformer;
    },
    async info() {
      calls.infoCount += 1;
      if (options.infoError) {
        throw options.infoError;
      }
      return (
        options.info ?? {
          format: "image/png",
          fileSize: FAKE_IMAGE_BYTES.byteLength,
          width: 1400,
          height: 600,
        }
      );
    },
    text: vi.fn(),
    hosted: {} as ImagesBinding["hosted"],
  } satisfies ImagesBinding;

  return { images, calls };
}

function mockUpstreamImage(contentType = "image/png", extraHeaders: Record<string, string> = {}) {
  return new Response(FAKE_IMAGE_BYTES, {
    status: 200,
    headers: { "Content-Type": contentType, ...extraHeaders },
  });
}

function makeEnv(
  images: ImagesBinding,
  overrides: Partial<Omit<WorkerEnv, "IMAGES">> = {},
): WorkerEnv {
  return {
    IMAGES: images,
    ALLOWED_HOSTS: "cdn.shopify.com",
    CACHE_CONTROL: "public, max-age=86400",
    ...overrides,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("routing and HTTP methods", () => {
  it("returns ok for GET /health", async () => {
    const { images } = createMockImages();
    const res = await handleRequest(new Request("https://worker.example/health"), makeEnv(images));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok" });
  });

  it("returns 200 with empty body for HEAD /health", async () => {
    const { images } = createMockImages();
    const res = await handleRequest(
      new Request("https://worker.example/health", { method: "HEAD" }),
      makeEnv(images),
    );
    expect(res.status).toBe(200);
    expect(res.body).toBeNull();
  });

  it("resolves relative paths against the default base URL and forwards v for cache-busting", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(mockUpstreamImage("image/jpeg"));
    const { images, calls } = createMockImages();

    const res = await handleRequest(
      new Request(
        "https://worker.example/products/HC_6098_Full_c5433navy_20d.jpg?v=1618415963&width=600&format=webp",
      ),
      makeEnv(images),
    );

    expect(res.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy.mock.calls[0]?.[0]).toBe(
      `${DEFAULT_BASE_URL}products/HC_6098_Full_c5433navy_20d.jpg?v=1618415963`,
    );
    expect(calls.transforms).toEqual([{ width: 600 }]);
    expect(calls.outputs).toEqual([{ format: "image/webp" }]);
  });

  it("ignores ?url= when a relative image path is provided", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(mockUpstreamImage("image/jpeg"));
    const { images } = createMockImages();

    const res = await handleRequest(
      new Request(
        `https://worker.example/products/shirt.jpg?url=${encodeURIComponent("https://evil.example/x.png")}`,
      ),
      makeEnv(images),
    );

    expect(res.status).toBe(200);
    expect(fetchSpy.mock.calls[0]?.[0]).toBe(`${DEFAULT_BASE_URL}products/shirt.jpg`);
  });

  it("preserves percent-encoded filenames in relative paths", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(mockUpstreamImage("image/jpeg"));
    const { images } = createMockImages();

    const res = await handleRequest(
      new Request("https://worker.example/products/my%20shirt.jpg?v=1"),
      makeEnv(images),
    );

    expect(res.status).toBe(200);
    expect(fetchSpy.mock.calls[0]?.[0]).toBe(`${DEFAULT_BASE_URL}products/my%20shirt.jpg?v=1`);
  });

  it("supports overriding IMAGE_BASE_URL (including without a trailing slash)", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(mockUpstreamImage("image/jpeg"));
    const { images } = createMockImages();

    const res = await handleRequest(
      new Request("https://worker.example/products/hat.jpg?v=42&format=webp"),
      makeEnv(images, { IMAGE_BASE_URL: "https://shop.example.com/cdn/shop" }),
    );

    expect(res.status).toBe(200);
    expect(fetchSpy.mock.calls[0]?.[0]).toBe(
      "https://shop.example.com/cdn/shop/products/hat.jpg?v=42",
    );
  });

  it("applies worker v over an existing v in ?url=", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(mockUpstreamImage("image/png"));
    const { images } = createMockImages();

    const res = await handleRequest(
      new Request(
        `https://worker.example/?url=${encodeURIComponent(`${SAMPLE_SHOPIFY_URL}?v=111`)}&v=222&format=png`,
      ),
      makeEnv(images),
    );

    expect(res.status).toBe(200);
    expect(fetchSpy.mock.calls[0]?.[0]).toBe(`${SAMPLE_SHOPIFY_URL}?v=222`);
  });

  it("tries products then files for bare relative paths", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("not found", { status: 404 }))
      .mockResolvedValueOnce(mockUpstreamImage("image/jpeg"));
    const { images } = createMockImages();

    const res = await handleRequest(
      new Request("https://worker.example/HC_6098_Full_c5433navy_20d.jpg?v=1618415963&format=webp"),
      makeEnv(images),
    );

    expect(res.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(fetchSpy.mock.calls[0]?.[0]).toBe(
      `${DEFAULT_BASE_URL}products/HC_6098_Full_c5433navy_20d.jpg?v=1618415963`,
    );
    expect(fetchSpy.mock.calls[1]?.[0]).toBe(
      `${DEFAULT_BASE_URL}files/HC_6098_Full_c5433navy_20d.jpg?v=1618415963`,
    );
  });

  it("uses products on the first try for bare relative paths", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(mockUpstreamImage("image/jpeg"));
    const { images } = createMockImages();

    const res = await handleRequest(
      new Request("https://worker.example/shirt.jpg?format=webp"),
      makeEnv(images),
    );

    expect(res.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy.mock.calls[0]?.[0]).toBe(`${DEFAULT_BASE_URL}products/shirt.jpg`);
  });

  it("does not fall back when the path already includes products or files", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("not found", { status: 404 }));
    const { images } = createMockImages();

    const res = await handleRequest(
      new Request("https://worker.example/files/missing.jpg"),
      makeEnv(images),
    );

    expect(res.status).toBe(404);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy.mock.calls[0]?.[0]).toBe(`${DEFAULT_BASE_URL}files/missing.jpg`);
  });

  it("returns 404 when a bare relative path misses both products and files", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("not found", { status: 404 }))
      .mockResolvedValueOnce(new Response("not found", { status: 404 }));
    const { images } = createMockImages();
    const res = await handleRequest(new Request("https://worker.example/other.jpg"), makeEnv(images));
    expect(res.status).toBe(404);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("returns 405 for non-GET/HEAD requests on root and image paths", async () => {
    const { images } = createMockImages();
    for (const target of ["https://worker.example/", "https://worker.example/products/shirt.jpg"]) {
      const res = await handleRequest(new Request(target, { method: "POST" }), makeEnv(images));
      expect(res.status).toBe(405);
      expect(res.headers.get("Allow")).toBe("GET, HEAD");
    }
  });
});

describe("source URL validation", () => {
  it.each([
    ["missing url", "https://worker.example/", 400],
    ["invalid url", "https://worker.example/?url=not-a-url", 400],
    [
      "http instead of https",
      `https://worker.example/?url=${encodeURIComponent("http://cdn.shopify.com/a.png")}`,
      400,
    ],
    [
      "embedded credentials",
      `https://worker.example/?url=${encodeURIComponent("https://user:pass@cdn.shopify.com/a.png")}`,
      400,
    ],
    [
      "custom port",
      `https://worker.example/?url=${encodeURIComponent("https://cdn.shopify.com:8443/a.png")}`,
      400,
    ],
    [
      "disallowed host",
      `https://worker.example/?url=${encodeURIComponent("https://evil.example/a.png")}`,
      403,
    ],
  ])("rejects %s with %i", async (_label, requestUrl, expectedStatus) => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const { images } = createMockImages();
    const res = await handleRequest(new Request(requestUrl), makeEnv(images));
    expect(res.status).toBe(expectedStatus);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("allows custom storefront domains configured in ALLOWED_HOSTS", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockUpstreamImage("image/jpeg"));
    const { images } = createMockImages();
    const res = await handleRequest(
      new Request(
        `https://worker.example/?url=${encodeURIComponent("https://shop.example.com/cdn/shop/files/hat.jpg")}&format=webp`,
      ),
      makeEnv(images, { ALLOWED_HOSTS: "cdn.shopify.com, shop.example.com" }),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("image/webp");
  });

  it.each([
    ["double leading slash", "https://worker.example//evil.example/a.png"],
    ["triple leading slash", "https://worker.example///evil.example/a.png"],
    ["embedded full URL", "https://worker.example/https://evil.example/a.png"],
    ["scheme-only URL", "https://worker.example/http:evil.example/a.png"],
    ["trailing slash", "https://worker.example/products/"],
    ["empty path segment", "https://worker.example/products//a.png"],
    ["encoded slash traversal", "https://worker.example/products/..%2f..%2fsecret.jpg"],
    ["encoded backslash traversal", "https://worker.example/products/..%5csecret.jpg"],
    ["null byte", "https://worker.example/products/a%00b.jpg"],
    ["malformed percent encoding", "https://worker.example/products/a%ZZ.jpg"],
  ])("rejects invalid relative path (%s) with 400", async (_label, requestUrl) => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const { images } = createMockImages();
    const res = await handleRequest(new Request(requestUrl), makeEnv(images));
    expect(res.status).toBe(400);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("returns 500 when IMAGE_BASE_URL is misconfigured", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const { images } = createMockImages();
    const res = await handleRequest(
      new Request("https://worker.example/products/a.jpg"),
      makeEnv(images, { IMAGE_BASE_URL: "http://cdn.shopify.com/s/files/" }),
    );
    expect(res.status).toBe(500);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("transform parameter validation", () => {
  it.each([
    "width=0",
    "width=-10",
    "width=10.5",
    "width=9999",
    "height=0",
    "fit=stretch",
    "gravity=diagonal",
    "gravity=1.5,0.5",
    "trim=10,20",
    "trim=-1,0,0,0",
    "trim=5000,0,0,0",
    "format=bmp",
    "quality=0",
    "quality=101",
    "anim=maybe",
    "background=javascript:alert(1)",
    "v=has spaces",
    "v=bad/value",
    `v=${"a".repeat(129)}`,
    "square=maybe",
    "square=1&width=800",
    "square=1&height=800",
  ])("rejects invalid query parameter %s with 400", async (param) => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const { images } = createMockImages();
    const res = await handleRequest(
      new Request(`https://worker.example/?url=${encodeURIComponent(SAMPLE_SHOPIFY_URL)}&${param}`),
      makeEnv(images),
    );
    expect(res.status).toBe(400);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("minimum height (height without width)", () => {
  it("upscales shorter sources to the requested height and preserves aspect ratio", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockUpstreamImage("image/jpeg"));
    const { images, calls } = createMockImages({
      info: { format: "image/jpeg", fileSize: 1000, width: 1400, height: 600 },
    });

    const res = await handleRequest(
      new Request(
        `https://worker.example/?url=${encodeURIComponent(SAMPLE_SHOPIFY_URL)}&height=800&format=webp`,
      ),
      makeEnv(images),
    );

    expect(res.status).toBe(200);
    expect(calls.infoCount).toBe(1);
    expect(calls.transforms).toEqual([{ height: 800, fit: "contain" }]);
    expect(calls.outputs).toEqual([{ format: "image/webp" }]);
  });

  it("skips resize when the source is already at least the minimum height", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockUpstreamImage("image/jpeg"));
    const { images, calls } = createMockImages({
      info: { format: "image/jpeg", fileSize: 1000, width: 1400, height: 600 },
    });

    const res = await handleRequest(
      new Request(
        `https://worker.example/?url=${encodeURIComponent(SAMPLE_SHOPIFY_URL)}&height=500&format=webp`,
      ),
      makeEnv(images),
    );

    expect(res.status).toBe(200);
    expect(calls.infoCount).toBe(1);
    expect(calls.transforms).toEqual([]);
    expect(calls.outputs).toEqual([{ format: "image/webp" }]);
  });

  it("does not treat height as a minimum when width is also provided", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockUpstreamImage("image/png"));
    const { images, calls } = createMockImages({
      info: { format: "image/png", fileSize: 1000, width: 1400, height: 600 },
    });

    const res = await handleRequest(
      new Request(
        `https://worker.example/?url=${encodeURIComponent(SAMPLE_SHOPIFY_URL)}&width=700&height=500&format=png`,
      ),
      makeEnv(images),
    );

    expect(res.status).toBe(200);
    expect(calls.infoCount).toBe(0);
    expect(calls.transforms).toEqual([{ width: 700, height: 500 }]);
  });
});

describe("square padding", () => {
  it("pads landscape images to max(width, height) with fit=pad", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockUpstreamImage("image/jpeg"));
    const { images, calls } = createMockImages({
      info: { format: "image/jpeg", fileSize: 1000, width: 1400, height: 600 },
    });

    const res = await handleRequest(
      new Request(
        `https://worker.example/?url=${encodeURIComponent(SAMPLE_SHOPIFY_URL)}&square=1&format=webp`,
      ),
      makeEnv(images),
    );

    expect(res.status).toBe(200);
    expect(calls.infoCount).toBe(1);
    expect(calls.transforms).toEqual([{ width: 1400, height: 1400, fit: "pad" }]);
    expect(calls.outputs).toEqual([{ format: "image/webp" }]);
  });

  it("pads portrait images to max(width, height) and applies background", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockUpstreamImage("image/png"));
    const { images, calls } = createMockImages({
      info: { format: "image/png", fileSize: 1000, width: 600, height: 1400 },
    });

    const res = await handleRequest(
      new Request(
        `https://worker.example/?url=${encodeURIComponent(SAMPLE_SHOPIFY_URL)}&square=1&background=%23ffffff&format=jpeg`,
      ),
      makeEnv(images),
    );

    expect(res.status).toBe(200);
    expect(calls.transforms).toEqual([
      { width: 1400, height: 1400, fit: "pad", background: "#ffffff" },
    ]);
    expect(calls.outputs).toEqual([{ format: "image/jpeg", background: "#ffffff" }]);
  });

  it("rejects square on SVG sources with 422", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockUpstreamImage("image/png"));
    const { images } = createMockImages({
      info: { format: "image/svg+xml" },
    });

    const res = await handleRequest(
      new Request(
        `https://worker.example/?url=${encodeURIComponent(SAMPLE_SHOPIFY_URL)}&square=1&format=png`,
      ),
      makeEnv(images),
    );

    expect(res.status).toBe(422);
  });
});

describe("upstream fetching and error mapping", () => {
  it("follows redirects to allowlisted hosts", async () => {
    const redirectTarget = "https://cdn.shopify.com/s/files/1/0000/0001/files/shirt-v2.png";
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(null, { status: 302, headers: { Location: redirectTarget } }),
      )
      .mockResolvedValueOnce(mockUpstreamImage("image/png"));

    const { images } = createMockImages();
    const res = await handleRequest(
      new Request(
        `https://worker.example/?url=${encodeURIComponent(SAMPLE_SHOPIFY_URL)}&format=png`,
      ),
      makeEnv(images),
    );

    expect(res.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(fetchSpy.mock.calls[1]?.[0]).toBe(redirectTarget);
  });

  it("blocks redirects to disallowed hosts", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(null, { status: 302, headers: { Location: "https://evil.example/x.png" } }),
      );

    const { images } = createMockImages();
    const res = await handleRequest(
      new Request(`https://worker.example/?url=${encodeURIComponent(SAMPLE_SHOPIFY_URL)}`),
      makeEnv(images),
    );

    expect(res.status).toBe(403);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it.each([
    [404, 404],
    [410, 404],
    [429, 503],
    [500, 502],
  ])("maps upstream HTTP %i to %i", async (upstreamStatus, expectedStatus) => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response("upstream error", { status: upstreamStatus }),
    );
    const { images } = createMockImages();
    const res = await handleRequest(
      new Request(`https://worker.example/?url=${encodeURIComponent(SAMPLE_SHOPIFY_URL)}`),
      makeEnv(images),
    );
    expect(res.status).toBe(expectedStatus);
  });

  it("rejects non-image Content-Type with 415", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response("<html>not an image</html>", {
        status: 200,
        headers: { "Content-Type": "text/html; charset=utf-8" },
      }),
    );
    const { images } = createMockImages();
    const res = await handleRequest(
      new Request(`https://worker.example/?url=${encodeURIComponent(SAMPLE_SHOPIFY_URL)}`),
      makeEnv(images),
    );
    expect(res.status).toBe(415);
  });

  it("rejects oversized Content-Length with 413", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      mockUpstreamImage("image/png", { "Content-Length": String(MAX_IMAGE_BYTES + 1) }),
    );
    const { images } = createMockImages();
    const res = await handleRequest(
      new Request(`https://worker.example/?url=${encodeURIComponent(SAMPLE_SHOPIFY_URL)}`),
      makeEnv(images),
    );
    expect(res.status).toBe(413);
  });

  it("maps upstream timeout to 504", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValueOnce(new DOMException("timed out", "TimeoutError"));
    const { images } = createMockImages();
    const res = await handleRequest(
      new Request(`https://worker.example/?url=${encodeURIComponent(SAMPLE_SHOPIFY_URL)}`),
      makeEnv(images),
    );
    expect(res.status).toBe(504);
  });
});

describe("transformation pipeline and response headers", () => {
  it("applies trim before resize, passes output options, and sets headers", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockUpstreamImage("image/png"));
    const { images, calls } = createMockImages();

    const params = new URLSearchParams({
      url: SAMPLE_SHOPIFY_URL,
      trim: "10,20,30,40",
      width: "600",
      height: "400",
      fit: "cover",
      gravity: "0.25,0.75",
      format: "webp",
      quality: "82",
      anim: "false",
    });

    const res = await handleRequest(
      new Request(`https://worker.example/?${params.toString()}`),
      makeEnv(images),
    );

    expect(res.status).toBe(200);
    expect(calls.inputCount).toBe(1);
    expect(calls.transforms).toEqual([
      { trim: { top: 10, right: 20, bottom: 30, left: 40 } },
      {
        width: 600,
        height: 400,
        fit: "cover",
        gravity: { x: 0.25, y: 0.75, mode: "remainder" },
      },
    ]);
    expect(calls.outputs).toEqual([{ format: "image/webp", quality: 82, anim: false }]);
    expect(res.headers.get("Content-Type")).toBe("image/webp");
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=86400");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(res.headers.get("Vary")).toBeNull();
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(FAKE_OUTPUT_BYTES);
  });

  it("supports trim=border, fit=pad background, and jpeg background flattening", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockUpstreamImage("image/png"));
    const { images, calls } = createMockImages();

    const params = new URLSearchParams({
      url: SAMPLE_SHOPIFY_URL,
      trim: "border",
      width: "500",
      height: "500",
      fit: "pad",
      background: "#ffffff",
      format: "jpg",
    });

    const res = await handleRequest(
      new Request(`https://worker.example/?${params.toString()}`),
      makeEnv(images),
    );

    expect(res.status).toBe(200);
    expect(calls.transforms).toEqual([
      { trim: "border" },
      { width: 500, height: 500, fit: "pad", background: "#ffffff" },
    ]);
    expect(calls.outputs).toEqual([{ format: "image/jpeg", background: "#ffffff" }]);
  });

  it("skips .transform() when only converting format", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockUpstreamImage("image/png"));
    const { images, calls } = createMockImages();

    const res = await handleRequest(
      new Request(
        `https://worker.example/?url=${encodeURIComponent(SAMPLE_SHOPIFY_URL)}&format=avif`,
      ),
      makeEnv(images),
    );

    expect(res.status).toBe(200);
    expect(calls.transforms).toEqual([]);
    expect(calls.outputs).toEqual([{ format: "image/avif" }]);
  });

  it.each([
    ["image/avif,image/webp,*/*", "image/png", "image/avif"],
    ["image/avif;q=0,image/webp,*/*", "image/png", "image/webp"],
    ["image/webp,image/apng,*/*", "image/jpeg", "image/webp"],
    ["text/html,*/*", "image/png", "image/png"],
  ])(
    "negotiates format=auto with Accept=%s and source=%s -> %s",
    async (accept, sourceType, expectedFormat) => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockUpstreamImage(sourceType));
      const { images, calls } = createMockImages();

      const res = await handleRequest(
        new Request(`https://worker.example/?url=${encodeURIComponent(SAMPLE_SHOPIFY_URL)}`, {
          headers: { Accept: accept },
        }),
        makeEnv(images),
      );

      expect(res.status).toBe(200);
      expect(calls.outputs).toEqual([{ format: expectedFormat }]);
      expect(res.headers.get("Vary")).toBe("Accept");
    },
  );

  it("returns headers with empty body for HEAD /", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockUpstreamImage("image/png"));
    const { images } = createMockImages();

    const res = await handleRequest(
      new Request(
        `https://worker.example/?url=${encodeURIComponent(SAMPLE_SHOPIFY_URL)}&format=webp`,
        { method: "HEAD" },
      ),
      makeEnv(images),
    );

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("image/webp");
    expect(res.body).toBeNull();
  });

  it("maps ImagesError code 9412 to 422", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(mockUpstreamImage("image/png"));
    const imagesError = Object.assign(new Error("Input is not an image"), { code: 9412 });
    const { images } = createMockImages({ outputError: imagesError });

    const res = await handleRequest(
      new Request(
        `https://worker.example/?url=${encodeURIComponent(SAMPLE_SHOPIFY_URL)}&format=webp`,
      ),
      makeEnv(images),
    );

    expect(res.status).toBe(422);
  });
});
