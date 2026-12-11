import { mkdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { readBenchConfig, type BenchConfig } from "./lib/env.js"
import { benchPackage, measuresOtherCheckout, packageRoot, resultsRoot } from "./lib/paths.js"
import {
    buildBaseline,
    failedRows,
    loadBaseline,
    renderReports,
    saveBaseline,
    type BenchReport
} from "./lib/report.js"
import { runCompile } from "./scenarios/compile.js"
import { runConfigShape } from "./scenarios/config-shape.js"
import { runTransformPass } from "./scenarios/transform-pass.js"
import { runTsServerDiagnostics } from "./scenarios/tsserver-diagnostics.js"
import { runTsServerEdit } from "./scenarios/tsserver-edit.js"

// Single benchmark entry point.
//
//   node dist/bench/index.js [scenario] [--full] [--save <name>] [--baseline <name>] [--against <path>]
//
// scenario: all (default) | transform | compile | tsserver | edit
//   --full           full statistics table instead of the median-only compact one
//   --save <name>    write a baseline snapshot to bench/results/<name>.json
//   --baseline <name>  compare each row's median against that saved snapshot
//   --against <path>   measure another built checkout in the same run, alternating
//                      with this one sample by sample (the `Δ ref` columns)
//
// The compare loop: `--save base` before a change, `--baseline base` after it.
// Two runs are minutes apart, so on a shared machine their difference includes
// whatever else the machine did in between; `--against` takes both sides of every
// pair under the same load.
// Every run also writes its rendered output to bench/results/report.txt.
// A row that fails (a checker error on the valid fixture, out of memory, a timeout)
// is reported in its table and makes the run exit with code 1.

// `config-shape` is investigative (it compares hypothetical config-type SHAPES with plain tsc, not
// the transform), so it runs only when named explicitly — never as part of `all`.
type Scenario = "all" | "compile" | "config-shape" | "edit" | "transform" | "tsserver"

const transcript: string[] = []
const reportFile           = path.join(resultsRoot, "report.txt")
const cli                  = parseArgs(process.argv.slice(2))
const config               = withCliOverrides(readBenchConfig(), cli)
const baseline             = cli.baseline === undefined ? undefined : await loadBaseline(baselineFile(cli.baseline))

printHeader(config, cli.scenario)

const reports = await runScenarios(cli.scenario, config)

for (const line of renderReports(reports, config.table, baseline)) {
    emit(line)
}

if (cli.save !== undefined) {
    const file = baselineFile(cli.save)

    await saveBaseline(file, buildBaseline(reports))
    emit("")
    emit(`Saved baseline to ${path.relative(process.cwd(), file)}`)
}

const failures = failedRows(reports)

if (failures.length > 0) {
    emit("")
    emit(`${failures.length} row(s) failed: ${failures.map((row) => row.name).join(", ")}`)
    process.exitCode = 1
}

// An older reference failing a row it never handled is a finding, not a failure of
// this checkout: reported, but the exit code stays with the current package.
const referenceFailures = reports.flatMap((report) => report.rows.filter((row) => row.reference?.failure !== undefined))

if (referenceFailures.length > 0) {
    emit("")
    emit(`The reference failed ${referenceFailures.length} row(s): ${referenceFailures.map((row) => row.name).join(", ")}`)
}

await writeReport()

async function runScenarios(scenario: Scenario, config: BenchConfig): Promise<BenchReport[]> {
    const reports: BenchReport[] = []

    // The transform scenario runs this checkout's transformer in-process, so it
    // cannot measure another one.
    if (scenario === "transform" && measuresOtherCheckout) {
        throw new Error("The transform scenario measures this checkout only; unset TS_MIXIN_BENCH_PACKAGE_ROOT.")
    }

    if ((scenario === "transform" || scenario === "config-shape") && config.reference !== undefined) {
        throw new Error(`The ${scenario} scenario measures this checkout only; drop --against.`)
    }

    if ((scenario === "all" && !measuresOtherCheckout && config.reference === undefined) || scenario === "transform") {
        reports.push(runTransformPass(config))
    }

    if (scenario === "all" || scenario === "compile") {
        reports.push(await runCompile(config))
    }

    if (scenario === "all" || scenario === "tsserver") {
        reports.push(await runTsServerDiagnostics(config))
    }

    if (scenario === "all" || scenario === "edit") {
        reports.push(await runTsServerEdit(config))
    }

    if (scenario === "config-shape") {
        reports.push(await runConfigShape(config))
    }

    return reports
}

function printHeader(config: BenchConfig, scenario: Scenario): void {
    emit("ts-mixin-class benchmarks")
    emit([
        `scenario=${scenario}`,
        `samples=${config.iterations}`,
        `warmups=${config.warmups}`,
        `table=${config.table}`
    ].join(" "))

    if (measuresOtherCheckout) {
        emit(`package=${packageRoot} (TS_MIXIN_BENCH_PACKAGE_ROOT; the transform scenario is skipped)`)
    }

    if (config.reference !== undefined) {
        emit([
            `reference=${config.reference.root}`,
            "(--against: rows alternate both packages sample by sample;",
            "Δ ref = median of the paired current/reference ratios; the transform scenario is skipped)"
        ].join(" "))
    }

    if (scenario === "all" || scenario === "transform") {
        emit(`transform-pass: innerIterations=${config.transformPassIterations} pass=${config.passMode}`)
    }

    if (scenario === "all" || scenario === "compile") {
        emit(`compile: planes=${config.compilePlanes.join(",")} timeout=${config.compileTimeout / 1000}s`)
    }

    if (scenario !== "transform") {
        emit([
            "fixtures:",
            `construction=${config.construction}`,
            `visibility=${config.propertyVisibility}`,
            `properties=${config.propertyCount}`,
            `deps=${config.graphOptions.minDependencyCount}-${config.graphOptions.maxDependencyCount}`,
            `window=${config.graphOptions.dependencyWindow}`,
            `seed=${config.graphOptions.seed}`,
            `statics=${config.staticCount}`
        ].join(" "))
    }
}

function withCliOverrides(config: BenchConfig, cli: CliArgs): BenchConfig {
    return {
        ...config,
        ...(cli.full ? { table: "full" as const } : {}),
        ...(cli.against === undefined ? {} : { reference: benchPackage(cli.against) })
    }
}

type CliArgs = {
    scenario  : Scenario,
    full      : boolean,
    save?     : string,
    baseline? : string,
    against?  : string
}

function parseArgs(args: string[]): CliArgs {
    const result: CliArgs = { scenario: "all", full: false }

    for (let index = 0; index < args.length; index++) {
        const arg = args[index]!

        // pnpm forwards the separator of `pnpm run bench -- --save base` verbatim.
        if (arg === "--") {
            continue
        }

        if (arg === "--full") {
            result.full = true
        } else if (arg === "--save") {
            result.save = requireValue(args, ++index, "--save")
        } else if (arg === "--baseline") {
            result.baseline = requireValue(args, ++index, "--baseline")
        } else if (arg === "--against") {
            result.against = requireValue(args, ++index, "--against")
        } else if (!arg.startsWith("--")) {
            result.scenario = scenarioArg(arg)
        } else {
            throw new Error(`Unknown benchmark flag ${JSON.stringify(arg)}.`)
        }
    }

    return result
}

function requireValue(args: string[], index: number, flag: string): string {
    const value = args[index]

    if (value === undefined || value.startsWith("--")) {
        throw new Error(`${flag} requires an argument.`)
    }

    return value
}

function scenarioArg(value: string): Scenario {
    if (
        value === "all" || value === "compile" || value === "config-shape" ||
        value === "edit" || value === "transform" || value === "tsserver"
    ) {
        return value
    }

    throw new Error(
        `Unknown benchmark scenario ${JSON.stringify(value)}. ` +
        "Use all, compile, config-shape, edit, transform, or tsserver."
    )
}

function baselineFile(name: string): string {
    return path.join(resultsRoot, name.endsWith(".json") ? name : `${name}.json`)
}

function emit(line = ""): void {
    console.log(line)
    transcript.push(line)
}

async function writeReport(): Promise<void> {
    await mkdir(resultsRoot, { recursive: true })
    await writeFile(reportFile, `${transcript.join("\n")}\n`)
    console.log("")
    console.log(`Report written to ${path.relative(process.cwd(), reportFile)}`)
}
