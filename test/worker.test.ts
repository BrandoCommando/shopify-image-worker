import { afterEach, describe, expect, it, vi } from "vitest";
import { handleRequest, type WorkerEnv } from "../src/index";
import { MAX_IMAGE_BYTES } from "../src/fetch-image";

const SAMPLE_SHOPIFY_URL = "https://cdn.shopify.com/s/files/1/0000/0001/files/shirt.png";
const FAKE_IMAGE_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const FAKE_OUTPUT_BYTES = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00]);

interface RecordedCalls {
  inputCount: number;
  transforms: ImageTransform[];
  outputs: ImageOutputOptions[];
}

function createMockImages(
  options: { outputError?: Error } = {},
): { images: ImagesBinding; calls: RecordedCalls } {
  const calls: RecordedCalls = { inputCount: 0, transforms: [], outputs: [] };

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
    info: vi.fn(),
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

  it("returns 404 for unknown paths", async () => {
    const { images } = createMockImages();
    const res = await handleRequest(new Request("https://worker.example/other"), makeEnv(images));
    expect(res.status).toBe(404);
  });

  it("returns 405 for non-GET/HEAD requests", async () => {
    const { images } = createMockImages();
    const res = await handleRequest(
      new Request("https://worker.example/", { method: "POST" }),
      makeEnv(images),
    );
    expect(res.status).toBe(405);
    expect(res.headers.get("Allow")).toBe("GET, HEAD");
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
