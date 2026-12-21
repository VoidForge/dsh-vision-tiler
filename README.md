# DSH Vision Tiler

[中文说明](README.zh-CN.md) · [Technical report](docs/DSH视觉分块插件v2技术报告.md) · [Dense-text benchmark](docs/密集文字识别五模型补充报告.md)

Tiling for DeepSeek Harness (DSH) vision models that keeps every tile at the resolution the DeepSeek-V4.1-Flash preprocessor preserves. The plugin reads one high-resolution image, plans overlapping coverage tiles aligned to the provider's 42 px vision-token grid with the fewest possible vision tokens, and returns an overview plus the tiles.

## Why it exists

DeepSeek prices each image by its dimensions and caps one image at 1024 vision tokens. Its preprocessor scales an image below 544×544 px up, rounds each side up to a multiple of 14 px, shrinks anything over the token cap, and only then cuts the image into 14 px patches, folding 3 × 3 patches into one token. A whole page therefore reaches the model at about one token per 11,700 source pixels, and small characters in receipts, tables, diagrams and long screenshots disappear.

The plugin restores the provider's own sampling density, one vision token per 42 × 42 source pixels, and keeps every tile inside the stretch where that preprocessing changes nothing:

- **42 px cells:** every side is a multiple of 42 px (3 patches of 14 px), so neither the patch alignment nor the 3 × 3 pooling runs off the edge of a tile.
- **No upscaling and no shrinking:** every tile is at least 544 × 544 px in area and inside the 1024-token cap, so the provider only patchifies it.
- **Fewest tokens per plan:** the planner searches every legal tile shape and keeps the plan with the least total vision tokens for the configured overlap.
- **100% geometric coverage:** coverage tiles are audited against every source pixel.
- **Overlapping seams:** the overlap is rounded to whole 42 px token cells, so neighbouring tiles sample the shared strip in the same phase.
- **Bounded batches:** large tile sets are returned in model-safe batches.
- **Traceable output:** each tile carries source coordinates, role, batch state, and coverage, and the batch reports a combined token estimate taken from DSH's own DeepSeek accounting.
- **No native image build:** v0.3.0 uses pure JavaScript plus bundled WebAssembly, avoiding `sharp`/libvips conflicts inside DSH Web.

## Install

Requirements: DeepSeek Harness 0.3.0-rc.1 or later, a vision-capable DSH model profile, and Node.js 24.22.3 or later (or 26.13.1 or later).

Pinned GitHub release:

```shell
dsh plugin --profile web add github:VoidForge/dsh-vision-tiler#v0.3.0
dsh --profile web --dump-config
```

The `v0.3.0` tag is created when the release is published; until then install from `#main`.

No `allow-build` entry is required. Runtime packages are declared in `package.json` and locked in `package-lock.json`; these files are the Node.js equivalent of Python's `requirements.txt`. An npm registry release is planned but is not yet published, so use the pinned GitHub command above.

![DSH Web showing Vision Tiler enabled (v0.2.3 screenshot)](assets/dsh-web-installed-v0.2.3.png)

## Use

Ask the model to call the registered `segment_image` tool and continue through every returned batch:

```text
Call segment_image for D:\images\document.png with overlap_ratio=0.18 and batch_index=0.
If `remaining` in the result is not `none`, repeat with the same path and overlap_ratio for every listed `batch_index` before answering.
Report uncertain_regions and cite the tile IDs used.
```

| Argument | Meaning |
|---|---|
| `path` | Absolute, or relative to the session working directory. It starts at the workspace root when the session records one, otherwise at the deployment fallback, and the `working_directory` tool's `cd` moves it |
| `overlap_ratio` | Overlap as a fraction of the tile side, clamped to `0`..`0.4`. Defaults to the `overlapRatio` setting, `0.1` unless configured. The effective overlap is rounded up to a whole 42 px vision-token cell |
| `batch_index` | Zero-based output batch |

The DSH profile must use a model that accepts image attachments. A text-only route can run the tiler, but it cannot pass the resulting images to the model.

## Configuration

The plugin exposes these options on its page in the DSH Plugins panel. `models` decides whether the tool exists for the current model at all.

| Option | Default | Meaning |
|---|---|---|
| `models` | `deepseek-flash`, `deepseek-v4.1` | Model id prefixes this tool is offered for. Matching is case-insensitive and prefix-based, so `deepseek-v4.1` covers `deepseek-v4.1-flash-1017` and provider-qualified ids such as `openrouter/deepseek/deepseek-v4.1-flash-1017`. The earlier `deepseek-v4-flash` and `deepseek-v4-pro` line is not matched by default. `*` allows every model; an empty list hides the tool. |
| `overlapRatio` | 0.1 | Overlap as a fraction of the tile side when the call omits `overlap_ratio`, valid from 0 to 0.499. A call value is clamped to 0..0.4; this setting is not. The effective overlap is rounded up to a whole 42 px cell. |
| `minOverlapPixels` | 42 | Smallest overlap between neighbouring tiles, in pixels. DeepSeek-V4.1-Flash tokenizes images in 3 × 14 px patches, so keep this a multiple of 42; any other value is rounded up. |
| `maxTotalTiles` | 256 | Tile-count ceiling before the tool refuses the image. |
| `maxImagesPerBatch` | 20 | Images per call, including the overview. |
| `includeOverview` | true | Return the whole source at the size DSH requests for it without tiling, which is the vanilla view of the file. Omitted when one coverage tile already spans the whole image. |
| `maxTileAspectRatio` | 49 | Upper bound on the longer tile side divided by the shorter one. 49 admits every shape the token budget allows; lowering it trades vision tokens for squarer tiles. |

### Settings page

Open Plugins, then Installed plugins, then the Vision tiler bundle. The form is on the bundle page, not on the card. It appears after the running app has read this bundle's browser half; that half is new, so restart DSH once (or switch the plugin off and on) before opening the page. A page reload alone does not rescan the package manifest.

Every field applies to the next `segment_image` call; saving does not restart the plugin. Saves go to the active profile's Cordis patch through the DSH settings service, which validates the whole configuration before accepting a value.

Clearing a number restores the value beneath your override: the plugin's installed configuration or its schema default. Clearing `models` saves an empty list and hides the tool; it does not restore the default prefixes.

The tool is registered per model step, so switching to a model outside `models` hides `segment_image` instead of tiling for a provider that already has its own image pipeline.

As of 2026-11-27, `deepseek-flash` and third-party ids such as `deepseek-v4.1-flash-1017` name the same checkpoint, so the default list covers both spellings. A newer checkpoint published under a different id needs its prefix added to `models`.

## Vision token budget

Every batch reports `estimatedVisionTokens` and `visionTokenCap`. The estimate comes from `deepSeekImageTokens` in `@deepseek-ai/dsh-llm-deepseek`, the accounting DSH uses to price a DeepSeek request, applied to the dimensions of the saved attachments DSH sends. It describes DeepSeek routes only; another provider prices images its own way. The plugin checks at load that the installed package still exports the functions it calls; the arithmetic itself is DSH's. If a DSH release moves or renames them, the plugin refuses to activate with a visible warning.

The planner picks the tile size, so the price of one tile depends on the plan:

| Image | Tokens |
|---|---:|
| 546×546, the smallest tile that clears the area floor | 184 |
| 798×798 | 382 |
| 1302×1302, the largest tile the token cap allows | 994 |
| 1512×1134 overview of a 4000×3000 page, the size DSH requests for the untiled file | 1001 |
| any image, provider cap | 1024 |

A coverage tile that DSH or the provider would resample or project is rejected with a `RangeError`: every tile is a multiple of 42 px on both sides, at least 544 × 544 px in area, and within 1024 tokens, so the provider only cuts it into patches. The overview is the source resampled to the dimensions DSH requests for the untiled file, so it costs exactly what attaching that file without tiling costs, and the provider preprocesses it the same way. Two cases move that size: a model route with an `imagePixelBudget` override such as `low` requests a smaller target, and a source that DSH renormalizes above its 4,194,304 px budget yields a target computed from the normalized dimensions. A direct `./core` caller that passes no `overviewTarget` gets the source size instead, which DSH refuses above 50 MiB. The no-resize guard assumes the attachment store's default normalization budget; a profile that lowers `normalizedImageMaxPixels` or `normalizedImageMaxDimension` can still downscale a saved tile, and the estimate then prices the saved size. The guard and the estimate assume the default high/original detail route: a binding `imagePixelBudget` override on a model route, such as `low` (512×512), resizes the request image, so the price can differ, and neither check reads that override. The `usage` field returned by the API remains authoritative.

## How it works

1. Decode PNG/JPEG/BMP/GIF/TIFF with Jimp and WebP with bundled WASM.
2. Apply EXIF orientation and reject images above the 100-million-pixel safety limit.
3. Plan coverage tiles: search every 42 px-aligned shape that clears the area floor and the token cap, keep those whose overlap satisfies `overlapRatio` and `minOverlapPixels`, and return the plan with the fewest total vision tokens, tie-broken by image count and then by how square the tile is.
4. When no tile fits, plan the source as one image instead and report it as `mode=single reason=source-below-minimum`.
5. Audit coverage, encode PNG attachments, and return bounded batches with coordinates. The overview is the source at the untiled request size, skipped when one coverage tile already spans the source.

The plugin guarantees geometric pixel coverage and an unchanged tile at the provider, not semantic recognition. Blurred input, compression artefacts, unusual fonts and model errors still require review.

## Limits

- A source is sent as a single image, reported as `mode=single reason=source-below-minimum`, when no 42 px-aligned tile of at least 544 × 544 px fits inside it, the source fits the 4096 px request limit, and the provider's 1024-token cap leaves that image at its delivered size. Smaller sources are therefore not tiled at all.
- A source that can be tiled only by breaking one of the configured bounds is refused with a `RangeError` naming that bound: an aspect beyond `maxTileAspectRatio`, an overlap the minimum makes impossible, more tiles than `maxTotalTiles`, a side beyond 4096 px, or one image over 1024 tokens.
- A tile or crop whose PNG passes 2 MiB is re-encoded to JPEG at quality 85 by DSH before the request; text pages stay well below that, dense photographic tiles can cross it.
- Rounding an overlap up to whole 42 px cells makes the effective ratio at least the configured one, and visibly higher on very small tiles.

## Evidence and reproducibility

- [v2 technical report](docs/DSH视觉分块插件v2技术报告.md)
- [Five-model dense-text report](docs/密集文字识别五模型补充报告.md)
- [Dense-text raw matrix](benchmarks/dense-text-matrix.json)
- [Five-model raw matrix](benchmarks/five-model-matrix.json)
- [Experiment runner](experiment/README.md)

The public repository contains aggregate results and reproducible generators, but never API keys or local caches. The two reports and both matrices were measured before the adaptive strategy and the detail crops were removed and before the tool result became a language-neutral key=value block, so they describe a configuration and an output format this release no longer offers.

## Development

```shell
npm install
npm test
npm pack
```

The test suite covers exact geometric coverage, seam overlap, safety caps, deterministic batching, lossless tile geometry, WebP/WASM decoding, EXIF orientation, and DSH tool rendering. See [CONTRIBUTING.md](CONTRIBUTING.md) and [SECURITY.md](SECURITY.md).

## License

MIT
