import type { BenchConfig } from "./env.js"
import type { BenchRow } from "./report.js"

export type Sample = {
    duration    : number,
    // Peak resident set size of the measured process, in kilobytes.
    peakMemory? : number
}

// Runs a row's warmups and samples. The first failure ends the row and is recorded
// on it instead of aborting the whole run: the remaining rows still measure, the
// report shows which shape broke, and the run exits non-zero (see `index.ts`).
// A failing shape is not sampled again, so a row that runs into a timeout costs one
// timeout, not one per sample.
export async function measureRow(
    name: string,
    config: BenchConfig,
    sample: () => Promise<Sample | Sample[]>
): Promise<BenchRow> {
    const durations: number[]  = []
    const peakMemory: number[] = []

    try {
        for (let index = 0; index < config.warmups; index++) {
            await sample()
        }

        for (let index = 0; index < config.iterations; index++) {
            for (const result of [ await sample() ].flat()) {
                durations.push(result.duration)

                if (result.peakMemory !== undefined) {
                    peakMemory.push(result.peakMemory)
                }
            }
        }
    } catch (error) {
        return { name, samples: durations, failure: error instanceof Error ? error.message : String(error) }
    }

    return {
        name,
        samples : durations,
        ...(peakMemory.length === 0 ? {} : { peakMemory })
    }
}
