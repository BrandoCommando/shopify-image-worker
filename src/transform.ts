import { HttpError } from "./errors";
import { MAX_DIMENSION, type ParsedTransformParams, type ResolvedOutputFormat } from "./validation";

function requireRasterDimensions(info: ImageInfoResponse, action: string): {
  width: number;
  height: number;
} {
  if (!("width" in info) || !("height" in info)) {
    throw new HttpError(422, `Cannot ${action} SVG images`);
  }
  if (info.width < 1 || info.height < 1) {
    throw new HttpError(422, "Source image has invalid dimensions");
  }
  return { width: info.width, height: info.height };
}

function buildSquareResize(
  info: ImageInfoResponse,
  params: ParsedTransformParams,
): Omit<ImageTransform, "trim"> {
  const { width, height } = requireRasterDimensions(info, "apply square padding to");
  const side = Math.min(Math.max(width, height), MAX_DIMENSION);

  const resize: Omit<ImageTransform, "trim"> = {
    ...params.resize,
    width: side,
    height: side,
    fit: params.resize.fit ?? "pad",
  };

  if (params.background !== undefined && resize.fit === "pad") {
    resize.background = params.background;
  }

  return resize;
}

/**
 * Height without width is a minimum-height upscale:
 * - source already taller/equal → skip resize
 * - source shorter → enlarge to that height, preserve aspect ratio
 */
function buildMinHeightResize(
  info: ImageInfoResponse,
  params: ParsedTransformParams,
): Omit<ImageTransform, "trim"> {
  const minHeight = params.resize.height;
  if (minHeight === undefined) {
    return params.resize;
  }

  const { height } = requireRasterDimensions(info, "apply height-only resize to");
  if (height >= minHeight) {
    return {};
  }

  return {
    ...params.resize,
    height: minHeight,
    // Default fit allows enlargement; scale-down would no-op on smaller sources.
    fit: params.resize.fit ?? "contain",
  };
}

function isHeightOnlyResize(resize: Omit<ImageTransform, "trim">): boolean {
  return resize.height !== undefined && resize.width === undefined;
}

/**
 * Applies the image transformation pipeline using the Cloudflare Images binding.
 *
 * Add additional chained `.transform(...)` or `.draw(...)` steps here to customize
 * processing (e.g. rotation, blur, sharpening, color adjustments, or watermarks).
 * Steps execute in the exact order they are chained.
 */
export async function transformImage(
  images: ImagesBinding,
  body: ReadableStream<Uint8Array>,
  params: ParsedTransformParams,
  outputFormat: ResolvedOutputFormat,
): Promise<ImageTransformationResult> {
  let inputBody = body;
  let resize = params.resize;
  const needsInfo = params.square || isHeightOnlyResize(params.resize);

  if (needsInfo) {
    const [infoStream, transformStream] = body.tee();
    inputBody = transformStream;
    const info = await images.info(infoStream);

    if (params.square) {
      resize = buildSquareResize(info, params);
    } else {
      resize = buildMinHeightResize(info, params);
    }
  }

  let pipeline = images.input(inputBody);

  // Crop/trim before resizing so target dimensions reflect the cropped region.
  if (params.trim !== undefined) {
    pipeline = pipeline.transform({ trim: params.trim });
  }

  if (Object.keys(resize).length > 0) {
    pipeline = pipeline.transform(resize);
  }

  const outputOptions: ImageOutputOptions = { format: outputFormat };
  if (params.quality !== undefined) {
    outputOptions.quality = params.quality;
  }
  if (params.anim !== undefined) {
    outputOptions.anim = params.anim;
  }
  if (params.background !== undefined && outputFormat === "image/jpeg") {
    outputOptions.background = params.background;
  }

  return pipeline.output(outputOptions);
}
