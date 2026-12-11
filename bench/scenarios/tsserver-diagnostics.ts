import { readFile } from "node:fs/promises"
import { performance } from "node:perf_hooks"
import {
    createBenchmarkFixture,
    defaultTsServerScenarios,
    previousWindowPropertiesScenario,
    scenarioDirectoryName,
    type BenchmarkFixture,
    type BenchmarkScenario
} from "../fixtures/generator.js"
import type { BenchConfig } from "../lib/env.js"
import { scenarioSizes } from "../lib/env.js"
import { measureRow } from "../lib/measure.js"
import { currentPackage, fixtureRoot, type BenchPackage } from "../lib/paths.js"
import type { BenchReport, BenchRow } from "../lib/report.js"
import {
    assertNoDiagnostics,
    assertSuccessfulTsServerResponse,
    createTsServerSession,
    openFile
} from "../lib/tsserver-session.js"

// End-to-end source-view path: one `semanticDiagnosticsSync` request against a
// freshly opened consumer file in a real tsserver.

export async function runTsServerDiagnostics(config: BenchConfig): Promise<BenchReport> {
    const rows: BenchRow[] = []
    const reference        = config.reference

    for (const scenario of diagnosticsScenarios(config)) {
        rows.push(await measureRow(
            scenarioDirectoryName(scenario),
            config,
            await diagnosticsSample(currentPackage, "current", scenario),
            reference === undefined ? undefined : await diagnosticsSample(reference, "reference", scenario)
        ))
    }

    return { id: "tsserver-diagnostics", title: "Tsserver semantic diagnostics", rows }
}

async function diagnosticsSample(
    pkg: BenchPackage,
    side: "current" | "reference",
    scenario: BenchmarkScenario
): Promise<() => Promise<{ duration: number }>> {
    const fixture = await createBenchmarkFixture({
        packageRoot : pkg.root,
        root        : fixtureRoot("tsserver", side),
        scenario
    })

    return async () => ({ duration: await runSemanticDiagnosticsRequest(pkg.tsserverFile, fixture) })
}

function diagnosticsScenarios(config: BenchConfig): BenchmarkScenario[] {
    const sizes = scenarioSizes("TS_MIXIN_BENCH_TSSERVER_SIZES")

    return sizes === undefined
        ? defaultTsServerScenarios(config.propertyCount, config.graphOptions, config.propertyVisibility, config.construction)
        : sizes.map((size) => {
            return previousWindowPropertiesScenario(
                size,
                config.propertyCount,
                config.graphOptions,
                config.propertyVisibility,
                config.construction
            )
        })
}

async function runSemanticDiagnosticsRequest(
    tsserverFile: string,
    { directory, consumerFile }: BenchmarkFixture
): Promise<number> {
    const text    = await readFile(consumerFile, "utf8")
    const session = createTsServerSession(tsserverFile, directory)

    try {
        await openFile(session, consumerFile, text)

        const start    = performance.now()
        const response = await session.sendRequest("semanticDiagnosticsSync", { file: consumerFile })
        const duration = performance.now() - start

        assertSuccessfulTsServerResponse(response, "semanticDiagnosticsSync")
        assertNoDiagnostics(response, consumerFile)

        return duration
    } finally {
        await session.close()
    }
}
