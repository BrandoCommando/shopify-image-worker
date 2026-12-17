import { HttpError } from "./errors";
import { MAX_DIMENSION, type ParsedTransformParams, type ResolvedOutputFormat } from "./validation";

function buildSquareResize(
  info: ImageInfoResponse,
  params: ParsedTransformParams,
): Omit<ImageTransform, "trim"> {
  if (!("width" in info) || !("height" in info)) {
    throw new HttpError(422, "Cannot apply square padding to SVG images");
  }

  const side = Math.min(Math.max(info.width, info.height), MAX_DIMENSION);
  if (side < 1) {
    throw new HttpError(422, "Source image has invalid dimensions for square padding");
  }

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

  if (params.square) {
    const [infoStream, transformStream] = body.tee();
    inputBody = transformStream;
    const info = await images.info(infoStream);
    resize = buildSquareResize(info, params);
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
