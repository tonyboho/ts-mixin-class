import {
    defaultPreviousWindowGraphOptions,
    type BenchmarkConstructionMode,
    type BenchmarkPropertyVisibility,
    type PreviousWindowGraphOptions
} from "../fixtures/generator.js"
import type { BenchPackage } from "./paths.js"
import type { TableMode } from "./report.js"

// Centralized environment-variable parsing. Every scenario reads its tunables
// from one BenchConfig so the knobs live in a single place instead of being
// re-parsed across files.

export type PassMode = "both" | "emit" | "source-view"

export type CompilePlane = "emit" | "source-view"

export type BenchConfig = {
    iterations              : number,
    warmups                 : number,
    table                   : TableMode,
    propertyCount           : number,
    propertyVisibility      : BenchmarkPropertyVisibility,
    construction            : BenchmarkConstructionMode,
    editCount               : number,
    transformPassIterations : number,
    passMode                : PassMode,
    graphOptions            : PreviousWindowGraphOptions,
    compilePlanes           : CompilePlane[],
    // Own statics per mixin in the compile scenario's statics and diamond rows.
    staticCount             : number,
    // Per `tsc` run, in milliseconds. A shape that regressed into an exponential
    // fails its row after this instead of stalling the whole run.
    compileTimeout          : number,
    // The package named by `--against`: every end-to-end row measures it too,
    // alternating with the current package sample by sample.
    reference?              : BenchPackage
}

export function readBenchConfig(): BenchConfig {
    const defaults = defaultPreviousWindowGraphOptions()

    return {
        iterations              : integerEnv("TS_MIXIN_BENCH_ITERATIONS", 3),
        warmups                 : integerEnv("TS_MIXIN_BENCH_WARMUPS", 1),
        table                   : tableMode(),
        propertyCount           : integerEnv("TS_MIXIN_BENCH_PROPERTY_COUNT", 1),
        propertyVisibility      : propertyVisibility(),
        construction            : constructionMode(),
        editCount               : integerEnv("TS_MIXIN_BENCH_EDIT_COUNT", 8),
        transformPassIterations : integerEnv("TS_MIXIN_BENCH_TRANSFORM_ITERATIONS", 80),
        passMode                : passMode(),
        graphOptions            : {
            dependencyWindow   : integerEnv("TS_MIXIN_BENCH_DEP_WINDOW", defaults.dependencyWindow),
            maxDependencyCount : integerEnv("TS_MIXIN_BENCH_DEP_MAX", defaults.maxDependencyCount),
            minDependencyCount : integerEnv("TS_MIXIN_BENCH_DEP_MIN", defaults.minDependencyCount),
            seed               : integerEnv("TS_MIXIN_BENCH_SEED", defaults.seed)
        },
        compilePlanes  : compilePlanes(),
        staticCount    : Math.max(1, integerEnv("TS_MIXIN_BENCH_STATIC_COUNT", 1)),
        compileTimeout : integerEnv("TS_MIXIN_BENCH_COMPILE_TIMEOUT_MS", 120_000)
    }
}

export function integerEnv(name: string, fallback: number): number {
    const value = process.env[name]

    if (value === undefined) {
        return fallback
    }

    const parsed = Number.parseInt(value, 10)

    return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback
}

// A size list from the scenario's own variable, else from TS_MIXIN_BENCH_SIZES. An
// empty value turns the rows off.
export function scenarioSizes(specificEnvName: string): number[] | undefined {
    return parseSizes(process.env[specificEnvName] ?? process.env.TS_MIXIN_BENCH_SIZES)
}

// A size list from this variable only.
export function explicitSizes(envName: string): number[] | undefined {
    return parseSizes(process.env[envName])
}

function parseSizes(sizes: string | undefined): number[] | undefined {
    return sizes?.split(",")
        .map((size) => Number.parseInt(size.trim(), 10))
        .filter((size) => Number.isFinite(size) && size > 0)
}

function compilePlanes(): CompilePlane[] {
    const value  = process.env.TS_MIXIN_BENCH_COMPILE_PLANES ?? "emit,source-view"
    const planes = value.split(",").map((plane) => plane.trim()).filter((plane) => plane !== "")

    for (const plane of planes) {
        if (plane !== "emit" && plane !== "source-view") {
            throw new Error(
                `Unknown TS_MIXIN_BENCH_COMPILE_PLANES entry ${JSON.stringify(plane)}. Use emit and/or source-view.`
            )
        }
    }

    return planes as CompilePlane[]
}

function tableMode(): TableMode {
    const value = process.env.TS_MIXIN_BENCH_TABLE ?? "compact"

    if (value === "compact" || value === "full") {
        return value
    }

    throw new Error(`Unknown TS_MIXIN_BENCH_TABLE ${JSON.stringify(value)}. Use compact or full.`)
}

function passMode(): PassMode {
    const value = process.env.TS_MIXIN_BENCH_PASS_MODE ?? "both"

    if (value === "both" || value === "emit" || value === "source-view") {
        return value
    }

    throw new Error(`Unknown TS_MIXIN_BENCH_PASS_MODE ${JSON.stringify(value)}. Use both, emit, or source-view.`)
}

function propertyVisibility(): BenchmarkPropertyVisibility {
    const value = process.env.TS_MIXIN_BENCH_PROPERTY_VISIBILITY ?? "implicit"

    if (value === "implicit" || value === "public") {
        return value
    }

    throw new Error(
        `Unknown TS_MIXIN_BENCH_PROPERTY_VISIBILITY ${JSON.stringify(value)}. Use implicit or public.`
    )
}

function constructionMode(): BenchmarkConstructionMode {
    const value = process.env.TS_MIXIN_BENCH_CONSTRUCTION ?? "plain"

    if (value === "plain" || value === "base") {
        return value
    }

    throw new Error(`Unknown TS_MIXIN_BENCH_CONSTRUCTION ${JSON.stringify(value)}. Use plain or base.`)
}
