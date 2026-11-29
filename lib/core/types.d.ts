export interface TileRect {
    id: string;
    row: number;
    column: number;
    left: number;
    top: number;
    width: number;
    height: number;
    role?: 'coverage' | 'source';
}
export interface CoverageAudit {
    totalPixels: number;
    coveredPixels: number;
    uncoveredPixels: number;
    duplicatedPixels: number;
    coverageRatio: number;
    duplicatedRatio: number;
    maxCoverageDepth: number;
}
export interface TilePlan {
    /** `single` when no 42-aligned tile fits the source and it is sent whole. */
    mode: 'single' | 'tiled';
    /** Why the plan fell back to one image; present only in `single` mode. */
    fallbackReason?: 'source-below-minimum';
    width: number;
    height: number;
    tileWidth: number;
    tileHeight: number;
    overlapX: number;
    overlapY: number;
    rows: number;
    columns: number;
    /** Vision tokens the provider charges for one image of this plan. */
    tokensPerTile: number;
    /** `tokensPerTile` multiplied by the number of images. */
    totalImageTokens: number;
    tiles: TileRect[];
    audit: CoverageAudit;
}
export interface TilePlannerOptions {
    overlapRatio?: number;
    minOverlapPixels?: number;
    maxTotalTiles?: number;
    maxTileAspectRatio?: number;
}
/** Dimensions for the overview: the size the model would receive without tiling. */
export type OverviewTargetResolver = (width: number, height: number) => {
    width: number;
    height: number;
};
export interface ImageTilerOptions extends TilePlannerOptions {
    /**
     * Overview dimensions; omitted means the overview keeps the source size, which DSH refuses above
     * its 50 MiB per-image limit. The plugin always passes a resolver.
     */
    overviewTarget?: OverviewTargetResolver;
    batchIndex?: number;
    maxImagesPerBatch?: number;
    includeOverview?: boolean;
    pngCompressionLevel?: number;
    signal?: AbortSignal;
}
export interface PreparedImage {
    kind: 'overview' | 'tile' | 'source';
    name: string;
    mediaType: 'image/png';
    data: Uint8Array;
    width: number;
    height: number;
    tile?: TileRect;
}
export interface PreparedImageBatch {
    imageSetId: string;
    sourceBytes: number;
    originalWidth: number;
    originalHeight: number;
    plan: TilePlan;
    batchIndex: number;
    batchCount: number;
    remainingBatchIndices: number[];
    tileIds: string[];
    overviewIncluded: boolean;
    images: PreparedImage[];
}
//# sourceMappingURL=types.d.ts.map