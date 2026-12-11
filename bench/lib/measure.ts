import type { BenchConfig } from "./env.js"
import type { BenchRow, RowSamples } from "./report.js"

export type Sample = {
    duration    : number,
    // Peak resident set size of the measured process, in kilobytes.
    peakMemory? : number,
    // CPU time of the measured process (user + system), in milliseconds.
    cpuTime?    : number
}

export type SampleFunction = () => Promise<Sample | Sample[]>

// Runs a row's warmups and samples. The first failure ends the row and is recorded
// on it instead of aborting the whole run: the remaining rows still measure, the
// report shows which shape broke, and the run exits non-zero (see `index.ts`).
// A failing shape is not sampled again, so a row that runs into a timeout costs one
// timeout, not one per sample.
//
// With a `reference` sample function (`--against`), the row measures both packages
// in alternation — current then reference, then reference then current, and so on —
// so a change in the machine's load hits both sides of a pair alike. Comparing two
// separate runs instead (`--save` / `--baseline`) on a shared machine produced ±40%
// differences out of nothing. Each side fails on its own. The spread of single
// samples stays; the report's `±` column states it (see `report.ts`).
export async function measureRow(
    name: string,
    config: BenchConfig,
    sample: SampleFunction,
    reference?: SampleFunction
): Promise<BenchRow> {
    const current = side(sample)
    const sides   = reference === undefined ? [ current ] : [ current, side(reference) ]

    for (let index = 0; index < config.warmups; index++) {
        for (const each of sides) {
            await run(each, false)
        }
    }

    for (let index = 0; index < config.iterations; index++) {
        for (const each of index % 2 === 0 ? sides : [ ...sides ].reverse()) {
            await run(each, true)
        }
    }

    return {
        name,
        ...current.result,
        ...(sides[1] === undefined ? {} : { reference: sides[1].result })
    }
}

type Side = {
    sample : SampleFunction,
    result : RowSamples
}

function side(sample: SampleFunction): Side {
    return { sample, result: { samples: [] } }
}

async function run(each: Side, record: boolean): Promise<void> {
    const result = each.result

    if (result.failure !== undefined) {
        return
    }

    try {
        for (const sample of [ await each.sample() ].flat()) {
            if (!record) {
                continue
            }

            result.samples.push(sample.duration)

            if (sample.peakMemory !== undefined) {
                (result.peakMemory ??= []).push(sample.peakMemory)
            }

            if (sample.cpuTime !== undefined) {
                (result.cpuTime ??= []).push(sample.cpuTime)
            }
        }
    } catch (error) {
        result.failure = error instanceof Error ? error.message : String(error)
    }
}
