/** Published provider cap on vision tokens for one image. */
export declare const MAX_IMAGE_VISION_TOKENS = 1024;
/** Provider per-side request limit, applied by DSH to every request image. */
export declare const MAX_REQUEST_IMAGE_SIDE = 4096;
/** The part of @deepseek-ai/dsh-llm-deepseek this plugin calls. */
export interface VisionAccountingApi {
    deepSeekImageTokens: unknown;
    deepSeekRequestImageDimensions: unknown;
    REQUEST_IMAGE_MAX_DIMENSION: unknown;
}
/**
 * Throw when the installed package no longer provides what this plugin calls. Pure and
 * injectable so a test can feed a stub instead of the real package.
 */
export declare function verifyVisionAccounting(api: VisionAccountingApi, version: string): void;
/** Check the installed package once, at plugin load. */
export declare function assertVisionAccounting(): void;
/**
 * Dimensions the model would receive for this source if it were attached without tiling.
 * The overview is produced at exactly these pixels, so it shows the vanilla view rather than a
 * size the plugin invented.
 */
export declare function resolveOverviewTarget(width: number, height: number): {
    width: number;
    height: number;
};
/** Vision tokens DeepSeek charges for one image as DSH sends it. */
export declare function providerVisionTokens(width: number, height: number): number;
/**
 * Throw before attachments are saved when the model would see a tile that the provider changed.
 *
 * A coverage tile must keep its own pixels: 42 px cells so the 14 px patch alignment and the 3 x 3
 * patch pooling are exact, at least 544 x 544 px so the provider's area floor never upscales it,
 * and inside the 1024-token cap so it is never shrunk. DSH must also leave the request dimensions
 * alone. The single whole-source image of a fallback plan is not checked here because the tool
 * reports it as mode=single reason=source-below-minimum.
 */
export declare function assertTileSentUnchanged(width: number, height: number): void;
//# sourceMappingURL=vision-accounting.d.ts.map