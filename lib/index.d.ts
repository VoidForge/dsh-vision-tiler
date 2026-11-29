import type { Context } from '@deepseek-ai/cordis';
import z from '@deepseek-ai/schemastery';
/** A configuration value whose current value can change without remounting the plugin. */
interface Live<T> {
    get(): T;
}
export interface Config {
    overlapRatio: Live<number | undefined>;
    minOverlapPixels: Live<number>;
    maxTotalTiles: Live<number>;
    maxImagesPerBatch: Live<number>;
    includeOverview: Live<boolean>;
    maxTileAspectRatio: Live<number>;
    models: Live<readonly string[]>;
}
export declare const Config: z<Schemastery.ObjectS<NoInfer<{
    overlapRatio: z<number, number, "volatile-defined">;
    minOverlapPixels: z<number, number, "volatile-defined">;
    maxTotalTiles: z<number, number, "volatile-defined">;
    maxImagesPerBatch: z<number, number, "volatile-defined">;
    includeOverview: z<boolean, boolean, "volatile-defined">;
    maxTileAspectRatio: z<number, number, "volatile-defined">;
    models: z<NoInfer<string[]>, NoInfer<string[]>, "volatile-defined">;
}>>, Schemastery.ObjectT<NoInfer<{
    overlapRatio: z<number, number, "volatile-defined">;
    minOverlapPixels: z<number, number, "volatile-defined">;
    maxTotalTiles: z<number, number, "volatile-defined">;
    maxImagesPerBatch: z<number, number, "volatile-defined">;
    includeOverview: z<boolean, boolean, "volatile-defined">;
    maxTileAspectRatio: z<number, number, "volatile-defined">;
    models: z<NoInfer<string[]>, NoInfer<string[]>, "volatile-defined">;
}>>, "plain">;
export declare const name = "dsh-vision-tiler";
export declare const inject: string[];
export declare function apply(ctx: Context, config: Config): void;
export {};
//# sourceMappingURL=index.d.ts.map