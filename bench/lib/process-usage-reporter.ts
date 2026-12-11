import { writeSync } from "node:fs"
import { processUsageMarker } from "./process-usage.js"

// Preloaded into each measured `tsc` process; see `process-usage.ts`.

process.on("exit", () => {
    const usage = process.resourceUsage()

    writeSync(2, `\n${processUsageMarker}${usage.maxRSS},${usage.userCPUTime + usage.systemCPUTime}\n`)
})
