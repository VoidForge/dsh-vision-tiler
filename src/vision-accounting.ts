/**
 * DeepSeek vision accounting taken from the host package.
 *
 * The plugin trusts the host's arithmetic. It checks only what crosses its own boundary: that the
 * installed package still exports the functions and limit it calls, that user configuration
 * stays inside the provider's request limits, and that every coverage tile reaches the model at
 * the size the tool reports.
 */
import { createRequire } from 'node:module';
import { longEdgeDimensions } from '@deepseek-ai/dsh-attachment';
import * as providerVision from '@deepseek-ai/dsh-llm-deepseek';
import { tileSurvivesPreprocessing } from './core/planner.js';

/** Published provider cap on vision tokens for one image. */
export const MAX_IMAGE_VISION_TOKENS = 1024;

/** Provider per-side request limit, applied by DSH to every request image. */
export const MAX_REQUEST_IMAGE_SIDE = providerVision.REQUEST_IMAGE_MAX_DIMENSION;

/** The part of @deepseek-ai/dsh-llm-deepseek this plugin calls. */
export interface VisionAccountingApi {
  deepSeekImageTokens: unknown;
  deepSeekRequestImageDimensions: unknown;
  REQUEST_IMAGE_MAX_DIMENSION: unknown;
}

const packageRequire = createRequire(import.meta.url);

function installedVersion(): string {
  try {
    return (packageRequire('@deepseek-ai/dsh-llm-deepseek/package.json') as { version?: string }).version ?? 'unknown';
  } catch {
    return 'unknown';
  }
}

/**
 * Throw when the installed package no longer provides what this plugin calls. Pure and
 * injectable so a test can feed a stub instead of the real package.
 */
export function verifyVisionAccounting(api: VisionAccountingApi, version: string): void {
  const fail = (detail: string): never => {
    throw new Error(
      `dsh-vision-tiler: ${detail}. Installed @deepseek-ai/dsh-llm-deepseek ${version} no longer `
      + 'provides the DeepSeek vision accounting this plugin calls. Update the plugin or install '
      + 'a supported DSH.',
    );
  };

  if (typeof api.deepSeekImageTokens !== 'function') fail('deepSeekImageTokens is not exported as a function');
  if (typeof api.deepSeekRequestImageDimensions !== 'function') {
    fail('deepSeekRequestImageDimensions is not exported as a function');
  }
  const limit = api.REQUEST_IMAGE_MAX_DIMENSION;
  if (typeof limit !== 'number' || !Number.isFinite(limit) || limit <= 0) {
    fail(`REQUEST_IMAGE_MAX_DIMENSION is ${String(limit)}, expected a positive number`);
  }
}

/** Check the installed package once, at plugin load. */
export function assertVisionAccounting(): void {
  verifyVisionAccounting(providerVision, installedVersion());
}

/** Dimensions of one request image after the projection and per-side cap DSH applies. */
function requestTarget(width: number, height: number): { width: number; height: number } {
  const projected = providerVision.deepSeekRequestImageDimensions(width, height);
  if (Math.max(projected.width, projected.height) <= MAX_REQUEST_IMAGE_SIDE) return projected;
  return longEdgeDimensions(width, height, MAX_REQUEST_IMAGE_SIDE);
}

/**
 * Dimensions the model would receive for this source if it were attached without tiling.
 * The overview is produced at exactly these pixels, so it shows the vanilla view rather than a
 * size the plugin invented.
 */
export function resolveOverviewTarget(width: number, height: number): { width: number; height: number } {
  return requestTarget(width, height);
}

/** Vision tokens DeepSeek charges for one image as DSH sends it. */
export function providerVisionTokens(width: number, height: number): number {
  const sent = requestTarget(width, height);
  return providerVision.deepSeekImageTokens(sent.width, sent.height);
}

/**
 * Throw before attachments are saved when the model would see a tile that the provider changed.
 *
 * A coverage tile must keep its own pixels: 42 px cells so the 14 px patch alignment and the 3 x 3
 * patch pooling are exact, at least 544 x 544 px so the provider's area floor never upscales it,
 * and inside the 1024-token cap so it is never shrunk. DSH must also leave the request dimensions
 * alone. The single whole-source image of a fallback plan is not checked here because the tool
 * reports it as mode=single reason=source-below-minimum.
 */
export function assertTileSentUnchanged(width: number, height: number): void {
  const sent = requestTarget(width, height);
  if (sent.width !== width || sent.height !== height) {
    throw new RangeError(
      `tile ${width}x${height} would be projected to ${sent.width}x${sent.height} before the model `
      + 'sees it; this is a bug in dsh-vision-tiler',
    );
  }
  if (tileSurvivesPreprocessing(width, height)) return;
  throw new RangeError(
    `tile ${width}x${height} would be resampled by DeepSeek preprocessing; this is a bug in dsh-vision-tiler`,
  );
}
