import { writeSync } from "node:fs"
import { peakMemoryMarker } from "./peak-memory.js"

// Preloaded into each measured `tsc` process; see `peak-memory.ts`.

process.on("exit", () => {
    writeSync(2, `\n${peakMemoryMarker}${process.resourceUsage().maxRSS}\n`)
})
