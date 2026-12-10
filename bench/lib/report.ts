import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"

// Shared result model and table rendering for every benchmark scenario.
//
// A scenario produces a BenchReport: a titled table whose rows each carry the
// raw duration samples for one measured case (plus an optional per-step
// breakdown shown in the full table, the measured process's peak memory, or the
// failure that ended the row). The orchestrator renders the reports and, when a
// saved baseline is supplied, appends delta columns comparing each row's medians
// against the baseline -- the "measure, change, measure, compare" loop.

export type TableMode = "compact" | "full"

export type BenchRow = {
    name        : string,
    samples     : number[],
    breakdown?  : Record<string, number>,
    // Peak resident set size per sample, in kilobytes.
    peakMemory? : number[],
    // Why the row stopped; its samples are then incomplete and not reported.
    failure?    : string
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
        withDelta     : baselineRows !== undefined
    }
    const lines               = [ renderHeader(layout) ]

    for (const row of report.rows) {
        lines.push(renderRow(row, layout, baselineRows?.[row.name]))

        if (row.failure !== undefined) {
            lines.push(...failureLines(row.failure).map((line) => `    ${line}`))
        }
    }

    return lines
}

type TableLayout = {
    table         : TableMode,
    breakdownKeys : string[],
    nameWidth     : number,
    withMemory    : boolean,
    withDelta     : boolean
}

function renderHeader(layout: TableLayout): string {
    const columns = [
        ...(layout.table === "compact" ? [ "median" ] : [ "min", "median", "mean", "max" ]),
        ...(layout.withMemory ? [ "peak mem" ] : []),
        ...(layout.table === "compact" ? [] : [ ...layout.breakdownKeys, "samples" ]),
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
        ...(layout.table === "compact"
            ? []
            : [
                ...layout.breakdownKeys.map((key) => {
                    return stats === undefined || row.breakdown?.[key] === undefined ? "-" : formatMs(row.breakdown[key]!)
                }),
                String(row.samples.length)
            ]),
        ...(layout.withDelta ? [ deltaCell(stats?.median, baseTime, baseFailed) ] : []),
        ...(layout.withDelta && layout.withMemory ? [ deltaCell(memory, baseMemory, baseFailed) ] : [])
    ]

    return [
        row.name.padEnd(layout.nameWidth),
        ...cells.map((cell) => cell.padStart(COLUMN_WIDTH))
    ].join(" ")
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

    const percent = ((current - base) / base) * 100
    const sign    = percent > 0 ? "+" : ""

    return `${sign}${percent.toFixed(1)}%`
}
