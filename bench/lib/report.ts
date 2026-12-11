import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"

// Shared result model and table rendering for every benchmark scenario.
//
// A scenario produces a BenchReport: a titled table whose rows each carry the
// raw duration samples for one measured case (plus an optional per-step
// breakdown shown in the full table, the measured process's peak memory and CPU
// time, or the failure that ended the row). The orchestrator renders the reports
// and, when a saved baseline is supplied, appends delta columns comparing each
// row's medians against the baseline -- the "measure, change, measure, compare"
// loop. A row measured with `--against` also carries the reference package's
// samples, taken in alternation with its own, and the `Δ ref` columns compare the
// two sample by sample.

export type TableMode = "compact" | "full"

export type RowSamples = {
    samples     : number[],
    // Peak resident set size per sample, in kilobytes.
    peakMemory? : number[],
    // CPU time per sample, in milliseconds.
    cpuTime?    : number[],
    // Why the row stopped; its samples are then incomplete and not reported.
    failure?    : string
}

export type BenchRow = RowSamples & {
    name       : string,
    breakdown? : Record<string, number>,
    // The same row measured on the `--against` package, sample for sample.
    reference? : RowSamples
}

export type BenchReport = {
    id    : string,
    title : string,
    rows  : BenchRow[]
}

export type BaselineRow = { median: number, mean: number, peakMemory?: number } | { failure: string }

export type Baseline = {
    savedAt : string,
    reports : Record<string, Record<string, BaselineRow>>
}

type DurationStats = {
    max    : number,
    mean   : number,
    median : number,
    min    : number
}

const NAME_WIDTH          = 52
const COLUMN_WIDTH        = 9
const FAILURE_LINES       = 3
const FAILURE_LINE_LENGTH = 160

export function renderReports(
    reports: BenchReport[],
    table: TableMode,
    baseline: Baseline | undefined
): string[] {
    const lines: string[] = []

    for (const report of reports) {
        lines.push("")
        lines.push(report.title)
        lines.push(...renderReport(report, table, baseline))
    }

    return lines
}

export function failedRows(reports: BenchReport[]): BenchRow[] {
    return reports.flatMap((report) => report.rows.filter((row) => row.failure !== undefined))
}

export function buildBaseline(reports: BenchReport[]): Baseline {
    const baseline: Baseline = { savedAt: new Date().toISOString(), reports: {} }

    for (const report of reports) {
        const rows: Record<string, BaselineRow> = {}

        for (const row of report.rows) {
            if (row.failure !== undefined) {
                rows[row.name] = { failure: firstLine(row.failure) }

                continue
            }

            const stats = durationStats(row.samples)

            rows[row.name] = {
                mean   : stats.mean,
                median : stats.median,
                ...(row.peakMemory === undefined ? {} : { peakMemory: durationStats(row.peakMemory).median })
            }
        }

        baseline.reports[report.id] = rows
    }

    return baseline
}

export async function saveBaseline(file: string, baseline: Baseline): Promise<void> {
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, `${JSON.stringify(baseline, null, 4)}\n`)
}

export async function loadBaseline(file: string): Promise<Baseline> {
    return JSON.parse(await readFile(file, "utf8")) as Baseline
}

function renderReport(report: BenchReport, table: TableMode, baseline: Baseline | undefined): string[] {
    const baselineRows        = baseline?.reports[report.id]
    const layout: TableLayout = {
        table,
        breakdownKeys : table === "full" ? collectBreakdownKeys(report) : [],
        nameWidth     : Math.max(NAME_WIDTH, ...report.rows.map((row) => row.name.length)),
        withMemory    : report.rows.some((row) => row.peakMemory !== undefined),
        withCpu       : report.rows.some((row) => row.cpuTime !== undefined),
        withReference : report.rows.some((row) => row.reference !== undefined),
        withDelta     : baselineRows !== undefined
    }
    const lines               = [ renderHeader(layout) ]

    for (const row of report.rows) {
        lines.push(renderRow(row, layout, baselineRows?.[row.name]))

        if (row.failure !== undefined) {
            lines.push(...failureLines(row.failure).map((line) => `    ${line}`))
        }

        if (row.reference?.failure !== undefined) {
            lines.push(...failureLines(`reference: ${row.reference.failure}`).map((line) => `    ${line}`))
        }
    }

    return lines
}

type TableLayout = {
    table         : TableMode,
    breakdownKeys : string[],
    nameWidth     : number,
    withMemory    : boolean,
    withCpu       : boolean,
    withReference : boolean,
    withDelta     : boolean
}

function renderHeader(layout: TableLayout): string {
    const columns = [
        ...(layout.table === "compact" ? [ "median" ] : [ "min", "median", "mean", "max" ]),
        ...(layout.withMemory ? [ "peak mem" ] : []),
        ...(layout.withCpu ? [ "cpu" ] : []),
        ...(layout.table === "compact" ? [] : [ ...layout.breakdownKeys, "samples" ]),
        ...(layout.withReference
            ? [
                "ref",
                "Δ ref",
                "±",
                ...(layout.withCpu ? [ "Δ ref cpu" ] : []),
                ...(layout.withMemory ? [ "Δ ref mem" ] : [])
            ]
            : []),
        ...(layout.withDelta ? [ "Δ base" ] : []),
        ...(layout.withDelta && layout.withMemory ? [ "Δ mem" ] : [])
    ]

    return [
        "name".padEnd(layout.nameWidth),
        ...columns.map((column) => column.padStart(COLUMN_WIDTH))
    ].join(" ")
}

function renderRow(row: BenchRow, layout: TableLayout, baselineRow: BaselineRow | undefined): string {
    const failed     = row.failure !== undefined
    const stats      = failed || row.samples.length === 0 ? undefined : durationStats(row.samples)
    const memory     = failed || row.peakMemory === undefined ? undefined : durationStats(row.peakMemory).median
    const cpu        = failed || row.cpuTime === undefined ? undefined : durationStats(row.cpuTime).median
    const timeCells  = layout.table === "compact"
        ? [ stats === undefined ? "FAILED" : formatMs(stats.median) ]
        : stats === undefined
            ? [ "FAILED", "-", "-", "-" ]
            : [ formatMs(stats.min), formatMs(stats.median), formatMs(stats.mean), formatMs(stats.max) ]
    const baseTime   = baselineRow === undefined || "failure" in baselineRow ? undefined : baselineRow.median
    const baseMemory = baselineRow === undefined || "failure" in baselineRow ? undefined : baselineRow.peakMemory
    const baseFailed = baselineRow !== undefined && "failure" in baselineRow
    const cells      = [
        ...timeCells,
        ...(layout.withMemory ? [ memory === undefined ? "-" : formatMemory(memory) ] : []),
        ...(layout.withCpu ? [ cpu === undefined ? "-" : formatMs(cpu) ] : []),
        ...(layout.table === "compact"
            ? []
            : [
                ...layout.breakdownKeys.map((key) => {
                    return stats === undefined || row.breakdown?.[key] === undefined ? "-" : formatMs(row.breakdown[key]!)
                }),
                String(row.samples.length)
            ]),
        ...(layout.withReference ? referenceCells(row, layout) : []),
        ...(layout.withDelta ? [ deltaCell(stats?.median, baseTime, baseFailed) ] : []),
        ...(layout.withDelta && layout.withMemory ? [ deltaCell(memory, baseMemory, baseFailed) ] : [])
    ]

    return [
        row.name.padEnd(layout.nameWidth),
        ...cells.map((cell) => cell.padStart(COLUMN_WIDTH))
    ].join(" ")
}

// The reference median, then each metric's paired delta: the median over the
// samples of `current[i] / reference[i] - 1`. Sample `i` of both sides comes from
// the same round of the alternation, so the pair saw the same machine load; a
// median of per-pair ratios discards a round that one load spike skewed, while a
// ratio of the two medians would mix rounds.
//
// `±` is the half-width of an approximate 95% interval around the time delta (the
// box-plot notch, 1.58 * IQR / sqrt(n), over the same ratios). Alternation removes
// the drift between two runs, not the spread of single runs: on a shared machine
// one compile of the same fixture varies by ±30%, so a delta inside `±` is not a
// difference. More samples narrow it.
function referenceCells(row: BenchRow, layout: TableLayout): string[] {
    const reference = row.reference
    const metrics   = [
        (samples: RowSamples) => samples.samples,
        ...(layout.withCpu ? [ (samples: RowSamples) => samples.cpuTime ] : []),
        ...(layout.withMemory ? [ (samples: RowSamples) => samples.peakMemory ] : [])
    ]
    // `Δ ref`, `±`, then the other metrics' deltas.
    const cells = (first: string, rest: string) => [ first, rest, ...metrics.slice(1).map(() => rest) ]

    if (reference === undefined) {
        return [ "-", ...cells("", "") ]
    }

    if (reference.failure !== undefined) {
        return [ "FAILED", ...cells(row.failure === undefined ? "ref FAIL" : "-", "-") ]
    }

    const ratios = metrics.map((metric) => {
        return row.failure === undefined ? pairedRatios(metric(row), metric(reference)) : []
    })
    const time   = ratios[0]!

    return [
        reference.samples.length === 0 ? "-" : formatMs(durationStats(reference.samples).median),
        time.length === 0 ? "-" : formatPercent(durationStats(time).median - 1),
        time.length < 3 ? "-" : `±${(medianInterval(time) * 100).toFixed(1)}%`,
        ...ratios.slice(1).map((each) => each.length === 0 ? "-" : formatPercent(durationStats(each).median - 1))
    ]
}

function pairedRatios(current: number[] | undefined, reference: number[] | undefined): number[] {
    const count            = Math.min(current?.length ?? 0, reference?.length ?? 0)
    const ratios: number[] = []

    for (let index = 0; index < count; index++) {
        if (reference![index]! > 0) {
            ratios.push(current![index]! / reference![index]!)
        }
    }

    return ratios
}

function medianInterval(values: number[]): number {
    const sorted = [ ...values ].sort((left, right) => left - right)

    return 1.58 * (quantile(sorted, 0.75) - quantile(sorted, 0.25)) / Math.sqrt(sorted.length)
}

function quantile(sorted: number[], fraction: number): number {
    const position = (sorted.length - 1) * fraction
    const lower    = Math.floor(position)
    const upper    = Math.ceil(position)

    return sorted[lower]! + (sorted[upper]! - sorted[lower]!) * (position - lower)
}

function deltaCell(current: number | undefined, base: number | undefined, baseFailed: boolean): string {
    if (current === undefined) {
        return "-"
    }

    if (baseFailed) {
        return "was FAIL"
    }

    return base === undefined ? "" : formatDelta(current, base)
}

function failureLines(failure: string): string[] {
    const lines = failure.split("\n")
        .map((line) => line.trim())
        .filter((line) => line !== "")
        .map((line) => line.length <= FAILURE_LINE_LENGTH ? line : `${line.slice(0, FAILURE_LINE_LENGTH - 1)}…`)

    return lines.length <= FAILURE_LINES
        ? lines
        : [ ...lines.slice(0, FAILURE_LINES), `(${lines.length - FAILURE_LINES} more lines)` ]
}

function firstLine(text: string): string {
    return text.split("\n").find((line) => line.trim() !== "")?.trim() ?? ""
}

function collectBreakdownKeys(report: BenchReport): string[] {
    const keys: string[] = []

    for (const row of report.rows) {
        for (const key of Object.keys(row.breakdown ?? {})) {
            if (!keys.includes(key)) {
                keys.push(key)
            }
        }
    }

    return keys
}

export function durationStats(values: number[]): DurationStats {
    const sorted = [ ...values ].sort((left, right) => left - right)
    const middle = Math.floor(sorted.length / 2)
    const median = sorted.length % 2 === 0
        ? (sorted[middle - 1]! + sorted[middle]!) / 2
        : sorted[middle]!

    return {
        max  : sorted.at(-1)!,
        mean : mean(sorted),
        min  : sorted[0]!,
        median
    }
}

export function mean(values: readonly number[]): number {
    return values.reduce((sum, value) => sum + value, 0) / values.length
}

function formatMs(value: number): string {
    return `${value.toFixed(value < 10 ? 3 : 1)}ms`
}

function formatMemory(kilobytes: number): string {
    return `${Math.round(kilobytes / 1024)}MB`
}

function formatDelta(current: number, base: number): string {
    if (base === 0) {
        return "n/a"
    }

    return formatPercent((current - base) / base)
}

function formatPercent(fraction: number): string {
    const percent = fraction * 100
    const sign    = percent > 0 ? "+" : ""

    return `${sign}${percent.toFixed(1)}%`
}
