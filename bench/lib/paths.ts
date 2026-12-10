import path from "node:path"
import { fileURLToPath } from "node:url"

// Resolved filesystem paths shared across scenarios. This module lives at
// dist/bench/lib/paths.js at runtime, so the bench's own checkout is three levels up.

const benchCheckout = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..")

// The package the end-to-end scenarios measure, with its own TypeScript: this
// checkout, or another BUILT checkout named by TS_MIXIN_BENCH_PACKAGE_ROOT — which
// runs the current scenarios against an older release. Fixtures and results stay in
// this checkout.
export const packageRoot = path.resolve(process.env.TS_MIXIN_BENCH_PACKAGE_ROOT ?? benchCheckout)
export const measuresOtherCheckout = packageRoot !== benchCheckout
export const generatedRoot = path.join(benchCheckout, "bench", "fixtures", "generated")
export const resultsRoot = path.join(benchCheckout, "bench", "results")
export const tscFile = path.join(packageRoot, "node_modules", "typescript", "bin", "tsc")
export const tsserverFile = path.join(packageRoot, "node_modules", "typescript", "lib", "tsserver.js")
