import { existsSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

// Resolved filesystem paths shared across scenarios. This module lives at
// dist/bench/lib/paths.js at runtime, so the bench's own checkout is three levels up.

const benchCheckout = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..")

// A built checkout of the package together with its own TypeScript.
export type BenchPackage = {
    root         : string,
    tscFile      : string,
    tsserverFile : string
}

export function benchPackage(root: string): BenchPackage {
    const resolved = path.resolve(root)
    const tscFile  = path.join(resolved, "node_modules", "typescript", "bin", "tsc")

    if (!existsSync(path.join(resolved, "package.json")) || !existsSync(tscFile)) {
        throw new Error(`${resolved} is not an installed checkout of the package (no package.json or TypeScript).`)
    }

    return {
        root         : resolved,
        tscFile,
        tsserverFile : path.join(resolved, "node_modules", "typescript", "lib", "tsserver.js")
    }
}

// The package the end-to-end scenarios measure: this checkout, or another BUILT
// checkout named by TS_MIXIN_BENCH_PACKAGE_ROOT — which runs the current scenarios
// against an older release. Fixtures and results stay in this checkout. The
// `--against` flag adds a second, reference package (see `index.ts`).
export const currentPackage = benchPackage(process.env.TS_MIXIN_BENCH_PACKAGE_ROOT ?? benchCheckout)
export const packageRoot = currentPackage.root
export const measuresOtherCheckout = packageRoot !== benchCheckout
export const generatedRoot = path.join(benchCheckout, "bench", "fixtures", "generated")
export const resultsRoot = path.join(benchCheckout, "bench", "results")
export const tscFile = currentPackage.tscFile

// Where a scenario generates its fixtures for one of the measured packages. Each
// package needs its own copy: a fixture reaches the package through a symlink in its
// `node_modules`.
export function fixtureRoot(scenario: string, side: "current" | "reference"): string {
    return path.join(generatedRoot, side === "current" ? scenario : `${scenario}-reference`)
}
