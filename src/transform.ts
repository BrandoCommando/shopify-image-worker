import type { ParsedTransformParams, ResolvedOutputFormat } from "./validation";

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
  let pipeline = images.input(body);

  // Crop/trim before resizing so target dimensions reflect the cropped region.
  if (params.trim !== undefined) {
    pipeline = pipeline.transform({ trim: params.trim });
  }

  if (Object.keys(params.resize).length > 0) {
    pipeline = pipeline.transform(params.resize);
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
