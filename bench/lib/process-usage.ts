import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

// A measured `tsc` reports its own resource usage: the bench preloads
// `process-usage-reporter.js` into it (`node --import`), which writes this marker and
// `process.resourceUsage()` to stderr when the process exits — the peak resident set
// size and the CPU time of all its threads (the checker plus V8's GC helpers). CPU
// time leaves out the time spent waiting for a core, but not a slowdown from caches,
// memory bandwidth or clock speed shared with other processes — on the shared
// development machine it varied as much as the wall time.
// A process that dies before exiting normally (out of memory, killed on timeout)
// reports nothing; its row fails anyway.

export const processUsageMarker = "__TS_MIXIN_BENCH_USAGE__="

export const processUsageReporterUrl = pathToFileURL(
    path.join(path.dirname(fileURLToPath(import.meta.url)), "process-usage-reporter.js")
).href

export type ProcessUsage = {
    // Kilobytes.
    peakMemory? : number,
    // Milliseconds, user + system.
    cpuTime?    : number
}

export function readProcessUsage(stderr: string): ProcessUsage {
    const match = new RegExp(`${processUsageMarker}(\\d+),(\\d+)`).exec(stderr)

    return match === null ? {} : { peakMemory: Number(match[1]), cpuTime: Number(match[2]) / 1000 }
}
