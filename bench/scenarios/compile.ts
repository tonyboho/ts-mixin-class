import { execFile } from "node:child_process"
import { rm } from "node:fs/promises"
import path from "node:path"
import { performance } from "node:perf_hooks"
import { promisify } from "node:util"
import {
    createBenchmarkFixture,
    defaultCompileScenarios,
    diamondScenario,
    previousWindowPropertiesScenario,
    requiredBaseChainScenario,
    scenarioDirectoryName,
    withStatics,
    type BenchmarkFixture,
    type BenchmarkScenario
} from "../fixtures/generator.js"
import { pretransformFixture, type PretransformForm } from "../fixtures/pretransform.js"
import type { BenchConfig, CompilePlane } from "../lib/env.js"
import { explicitSizes, scenarioSizes } from "../lib/env.js"
import { measureRow, type Sample } from "../lib/measure.js"
import { currentPackage, fixtureRoot, type BenchPackage } from "../lib/paths.js"
import { processUsageReporterUrl, readProcessUsage } from "../lib/process-usage.js"
import type { BenchReport, BenchRow } from "../lib/report.js"

// End-to-end compile: a clean `tsc -p` over a generated multi-file project, in each
// plane. `emit` is the build; `source-view` is `tsc --noEmit`, the program the
// editor checks — the transformer builds a different tree for it, so neither plane
// stands in for the other. With `--against`, every row except the pretransformed
// ones (rewritten by this checkout's transformer) compiles a second copy of the
// fixture with the reference package.

const execFileAsync = promisify(execFile)

type CompileVariant = {
    scenario      : BenchmarkScenario,
    plane         : CompilePlane,
    pretransform? : PretransformForm
}

type CompileFixtures = {
    current    : BenchmarkFixture,
    reference? : BenchmarkFixture
}

export async function runCompile(config: BenchConfig): Promise<BenchReport> {
    const rows: BenchRow[] = []
    // Both planes of a scenario compile one fixture: every sample starts from a
    // clean `dist` anyway.
    const fixtures = new Map<string, CompileFixtures>()

    for (const variant of compileVariants(config)) {
        const scenario  = variant.pretransform === undefined
            ? variant.scenario
            : { ...variant.scenario, name: `${variant.scenario.name}-pre-${variant.pretransform}` }
        const reference = variant.pretransform === undefined ? config.reference : undefined
        let fixture     = fixtures.get(scenario.name)

        if (fixture === undefined) {
            const current = await createBenchmarkFixture({
                packageRoot : currentPackage.root,
                root        : fixtureRoot("compile", "current"),
                scenario
            })

            if (variant.pretransform !== undefined) {
                await pretransformFixture(current, variant.pretransform)
            }

            fixture = reference === undefined
                ? { current }
                : {
                    current,
                    reference : await createBenchmarkFixture({
                        packageRoot : reference.root,
                        root        : fixtureRoot("compile", "reference"),
                        scenario
                    })
                }
            fixtures.set(scenario.name, fixture)
        }

        const compile = (pkg: BenchPackage, compiled: BenchmarkFixture) => () => {
            return runCleanCompile(pkg.tscFile, compiled, variant.plane, config.compileTimeout)
        }

        rows.push(await measureRow(
            variantName(variant),
            config,
            compile(currentPackage, fixture.current),
            reference === undefined || fixture.reference === undefined
                ? undefined
                : compile(reference, fixture.reference)
        ))
    }

    return { id: "compile", title: "Compile (tsc -p)", rows }
}

// Emit rows keep their historical names so older baselines still line up.
function variantName(variant: CompileVariant): string {
    return [
        scenarioDirectoryName(variant.scenario),
        variant.pretransform === undefined ? undefined : `pre-${variant.pretransform}`,
        variant.plane === "emit" ? undefined : variant.plane
    ].filter((part) => part !== undefined).join("-")
}

// `TS_MIXIN_BENCH_PRETRANSFORM=1` adds, for every requiredBase scenario, two extra rows
// compiled from the fixture's PRE-TRANSFORMED (emit-plane) output with the plugin
// stripped: `…-pre-flat` (the shapes the transform emits today) and `…-pre-phantom`
// (the ancestors-only interface on the factory `base` parameter). The pair isolates the
// phantom idea's checker effect — see `fixtures/pretransform.ts`. A pretransformed
// fixture no longer runs the plugin, so it has no source-view row.
function compileVariants(config: BenchConfig): CompileVariant[] {
    const pretransform = process.env["TS_MIXIN_BENCH_PRETRANSFORM"] === "1"

    return compileScenarios(config).flatMap((scenario): CompileVariant[] => [
        ...config.compilePlanes.map((plane) => ({ scenario, plane })),
        ...(pretransform && scenario.baseChainDepth !== undefined
            ? [
                { scenario, plane: "emit" as const, pretransform: "flat" as const },
                { scenario, plane: "emit" as const, pretransform: "phantom" as const }
            ]
            : [])
    ])
}

function compileScenarios(config: BenchConfig): BenchmarkScenario[] {
    const sizes = scenarioSizes("TS_MIXIN_BENCH_SIZES")
    const plain = sizes === undefined
        ? defaultCompileScenarios(config.propertyCount, config.graphOptions, config.propertyVisibility, config.construction)
        : sizes.map((size) => {
            return previousWindowPropertiesScenario(
                size,
                config.propertyCount,
                config.graphOptions,
                config.propertyVisibility,
                config.construction
            )
        })

    // The same corpus with required bases — the resolver's heavy path is measured
    // only here (the plain corpus has no `extends` chains at all).
    const requiredBase = requiredBaseSizes(sizes).map((size) => {
        return requiredBaseChainScenario(
            size,
            config.propertyCount,
            config.graphOptions,
            config.propertyVisibility,
            config.construction
        )
    })

    // Mixins with own statics: the shape where inherited statics are actually
    // compared (TS2321 on deep graphs, exponential checker memory per #63560). The
    // plain corpus has none, and empty statics are accepted without comparing.
    const statics = (scenarioSizes("TS_MIXIN_BENCH_STATICS_SIZES") ?? [ 40 ]).map((size) => {
        return withStatics(
            previousWindowPropertiesScenario(
                size,
                config.propertyCount,
                config.graphOptions,
                config.propertyVisibility,
                config.construction
            ),
            config.staticCount
        )
    })

    // The deepest diamonds per mixin. Does not follow TS_MIXIN_BENCH_SIZES: a
    // release-sized diamond is a stress test, not a benchmark row.
    const diamonds = (explicitSizes("TS_MIXIN_BENCH_DIAMOND_DEPTHS") ?? [ 30 ]).map((depth) => {
        return withStatics(
            diamondScenario(depth, config.propertyCount, config.propertyVisibility, config.construction),
            config.staticCount
        )
    })

    return [ ...plain, ...requiredBase, ...statics, ...diamonds ]
}

function requiredBaseSizes(defaultSizes: number[] | undefined): number[] {
    return scenarioSizes("TS_MIXIN_BENCH_REQUIRED_BASE_SIZES") ?? defaultSizes ?? [ 30 ]
}

async function runCleanCompile(
    tscFile: string,
    { tsconfigFile, directory }: BenchmarkFixture,
    plane: CompilePlane,
    timeout: number
): Promise<Sample> {
    await rm(path.join(directory, "dist"), { force: true, recursive: true })

    const args  = [
        "--import",
        processUsageReporterUrl,
        tscFile,
        "-p",
        tsconfigFile,
        ...(plane === "source-view" ? [ "--noEmit" ] : [])
    ]
    const start = performance.now()

    try {
        const { stderr } = await execFileAsync(process.execPath, args, {
            cwd       : directory,
            maxBuffer : 10 * 1024 * 1024,
            timeout
        })
        const duration   = performance.now() - start

        return { duration, ...readProcessUsage(stderr) }
    } catch (error) {
        throw commandError("tsc", error, timeout)
    }
}

// The row's failure report: what broke first, then the checker's own output.
function commandError(command: string, error: unknown, timeout: number): Error {
    const failure = error as {
        killed?  : boolean,
        message? : string,
        stderr?  : string | Buffer,
        stdout?  : string | Buffer
    }
    const stdout  = outputToString(failure.stdout).trim()
    const stderr  = outputToString(failure.stderr)

    if (failure.killed === true) {
        return new Error(`${command} timed out after ${timeout / 1000}s`)
    }

    // V8's own report (the last GCs and a native stack) says nothing about the shape.
    if (/heap out of memory/i.test(stderr)) {
        return new Error(`${command} ran out of memory`)
    }

    return new Error([
        `${command} failed`,
        stdout,
        stdout === "" ? stderr.trim() || failure.message : undefined
    ].filter((part) => part !== undefined && part !== "").join("\n"))
}

function outputToString(output: string | Buffer | undefined): string {
    return Buffer.isBuffer(output) ? output.toString("utf8") : output ?? ""
}
