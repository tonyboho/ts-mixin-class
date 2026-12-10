import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

// A measured `tsc` reports its own peak memory: the bench preloads
// `peak-memory-reporter.js` into it (`node --import`), which writes this marker and
// `process.resourceUsage().maxRSS` (kilobytes) to stderr when the process exits.
// A process that dies before exiting normally (out of memory, killed on timeout)
// reports nothing; its row fails anyway.

export const peakMemoryMarker = "__TS_MIXIN_BENCH_MAX_RSS_KB__="

export const peakMemoryReporterUrl = pathToFileURL(
    path.join(path.dirname(fileURLToPath(import.meta.url)), "peak-memory-reporter.js")
).href

export function readPeakMemory(stderr: string): number | undefined {
    const match = new RegExp(`${peakMemoryMarker}(\\d+)`).exec(stderr)

    return match === null ? undefined : Number(match[1])
}
