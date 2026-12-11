# Benchmarks

One command, one fixed set of metrics:

```bash
pnpm --silent run bench
```

It builds the package, runs every scenario with the pinned default config, prints
a full statistics table per scenario, and writes the same output to
`bench/results/report.txt` (gitignored). A run takes about five minutes. Use `--silent` to drop
pnpm's command echo.

This is the canonical run: the defaults are fixed (3 samples + 1 warmup; transform
sizes `25/80/80/160`; fixture sizes `10,30` — `10,30,80` for tsserver — plus the
compile rows below; `implicit` properties; `plain` construction; dependency window
`8`, seed `19871`), so two runs are comparable without passing any flags. The
environment variables below only matter when you deliberately want a different
shape; the everyday loop needs none of them.

A row that fails — a checker error on the (valid) generated project, running out of
memory, a timeout — is marked `FAILED` with the first lines of the error under it,
the other rows still run, and the whole run exits with code 1.

## Scenarios

Each scenario maps to one way the transformer is actually used:

| Scenario | Command | What it measures | Transformer path |
| --- | --- | --- | --- |
| `transform` | `pnpm run bench:transform` | the per-file transform pipeline, no compiler around it | source-view + emit |
| `compile` | `pnpm run bench:compile` | one clean `tsc -p` over a generated project, and its peak memory | emit and source view (`--noEmit`), cross-file |
| `tsserver` | `pnpm run bench:tsserver` | one `semanticDiagnosticsSync` request in a real tsserver | source-view |
| `edit` | `pnpm run bench:edit` | edit a mixin + re-request consumer diagnostics (hottest IDE path) | source-view, incremental |

`pnpm run bench` runs all four. `node dist/bench/index.js <scenario>` runs one.

`compile` measures every row in both planes: the build (`tsc -p`) and the program the
editor checks (`tsc -p --noEmit`, row suffix `-source-view`). The transformer builds
a different tree for each, so one plane says nothing about the other. Besides the
plain corpus it runs three variants:

- `base-chain` — every mixin extends a class from one deep `extends` chain; the only
  rows that exercise the required-base resolver (the plain corpus has no `extends`
  at all). Default: size 30.
- `statics` — every mixin declares its own `static`, and the consumer reads them.
  Without statics the inherited static types are empty and the checker accepts them
  without comparing, so the plain corpus cannot show a regression there. Default:
  size 40.
- `diamond` — every mixin applies the two before it, with statics: the number of
  paths to the root grows like Fibonacci with depth, which exposes any per-path work
  in the checker. Default: depth 30.

Both shapes once broke without the plain rows noticing: from 40 mixins the source
view ran out of memory (TypeScript issue #63560, now worked around by the plugin),
and inherited statics produced TS2321 on deep diamonds.

The `transform` scenario is in-process and fast (no `tsc`/`tsserver` fork), so it
is the right place to judge a transformer change before writing it. The other
three are end-to-end regression guards where the transformer's own cost is
diluted by TypeScript's bind + check.

There is also an **investigative** scenario, run only when named explicitly (never
by `pnpm run bench`):

| Scenario | Command | What it measures |
| --- | --- | --- |
| `config-shape` | `pnpm run bench:config-shape` | the checker cost of how the `<Class>Config` type could be SHAPED, over a deep `extends` hierarchy |

It does **not** exercise the transform — it hand-models the type surface each
candidate strategy would emit (`baseline` / `flat` = current / `tree-import` /
`tree-symbol` / `tree-static-symbol`) and compiles each with plain `tsc`, so the
numbers isolate the representation's own cost (see TODO.md → "Tree (incremental)
config"). It runs a **depth sweep** so the scaling curve is visible (`flat` ~O(D²),
`tree-import` ~O(D)). Knobs: `TS_MIXIN_BENCH_CONFIG_DEPTHS` (comma list, default
`4,8,16,32`), `TS_MIXIN_BENCH_CONFIG_CHAINS` (15), `TS_MIXIN_BENCH_CONFIG_PROPS` (6).

## Compare a change (measure, change, measure, compare)

### Both versions in one run: `--against`

Measure the two versions in the same run. Build the other one in a separate
worktree and pass its path:

```bash
git worktree add --detach ../ts-mixin-class-0.0.19 ts-mixin-class@0.0.19
(cd ../ts-mixin-class-0.0.19 && pnpm install --frozen-lockfile && pnpm run build)
TS_MIXIN_BENCH_ITERATIONS=15 pnpm --silent run bench:compile -- --against ../ts-mixin-class-0.0.19
```

Every `compile`, `tsserver` and `edit` row then generates a second copy of its
fixture, linked to that package and its own TypeScript, and alternates the two
sample by sample: current, reference, reference, current, … The extra columns:

- `ref` — the reference package's median;
- `Δ ref` — the median over the rounds of `current / reference − 1`; the two
  samples of a round ran back to back, under the same load;
- `±` — an approximate 95% interval around `Δ ref` (1.58 × IQR / √n over the
  same ratios). A `Δ ref` inside it is not a difference;
- `Δ ref cpu`, `Δ ref mem` — the same paired delta for the CPU time and peak
  memory of the `tsc` process (compile rows only).

Take enough samples. On a shared machine a single compile of the same fixture
varies by ±30%, so the default 3 samples leave a `±` of tens of percent.
`--against .` measures this checkout against itself and shows how noisy the
machine is. A reference row that fails shows `ref FAIL`, with its error under the
row; only failures of the current package set the exit code. The `transform` scenario runs this checkout's transformer in-process, so it is
skipped.

To measure your own source change, keep the state before it in a worktree
(`git worktree add --detach ../before HEAD`, then install and build it there), and
run the changed checkout with `--against ../before`.

### Saved baselines: `--save` / `--baseline`

Save a baseline, make the source change, re-run against the baseline:

```bash
# before the change
pnpm --silent run bench -- --save base

# ... edit src/ ...

# after the change: same metrics plus a Δ column vs the saved baseline
pnpm --silent run bench -- --baseline base
```

Baselines are JSON snapshots in `bench/results/` (gitignored). `--save`/
`--baseline` take a name with or without the `.json` suffix. The Δ column
compares each row's median against the baseline's, and `Δ mem` its peak memory.
A row that failed in the baseline shows `was FAIL`.

The two runs are minutes apart, so their Δ also contains whatever else the machine
did in between: on a shared machine unchanged code has shown ±40%. Use it to spot
large changes; to decide whether a change costs time, use `--against`.

`TS_MIXIN_BENCH_PACKAGE_ROOT=<path>` runs the end-to-end scenarios against another
built checkout instead of this one (the `transform` scenario is skipped). With
`--against` it lets both sides be other checkouts.

## Output detail

`pnpm run bench` uses the full table (min / median / mean / max, sample count,
and the transform-pass step breakdown). Compile rows also show the `tsc` process's
peak memory and CPU time. The single-scenario scripts and a bare
`node dist/bench/index.js` default to a compact median-only table; pass `--full`
to expand them, or `--full` is implied for the top-level `bench` script.

## Common settings (environment)

```bash
TS_MIXIN_BENCH_ITERATIONS=3        # samples per row
TS_MIXIN_BENCH_WARMUPS=1           # warmup samples (not recorded)
TS_MIXIN_BENCH_TABLE=compact|full  # same as --full
```

### `transform` scenario

```bash
TS_MIXIN_BENCH_PASS_MODE=both|source-view|emit   # which pipelines to time
TS_MIXIN_BENCH_TRANSFORM_ITERATIONS=80           # inner passes per sample
TS_MIXIN_BENCH_TRANSFORM_SCENARIOS=80:3:4:8,...  # mixins:props:window:consumers
```

`TS_MIXIN_BENCH_TRANSFORM_ITERATIONS` is the number of transform passes inside
each measured sample; raising it steadies the per-pass timing.

### `compile`, `tsserver`, `edit` scenarios (generated fixtures)

```bash
TS_MIXIN_BENCH_SIZES=10,30              # default size list for all three groups
TS_MIXIN_BENCH_TSSERVER_SIZES=10,30,80  # override for tsserver
TS_MIXIN_BENCH_EDIT_SIZES=10,30         # override for edit
TS_MIXIN_BENCH_REQUIRED_BASE_SIZES=30   # override for the compile base-chain rows
TS_MIXIN_BENCH_STATICS_SIZES=40         # override for the compile statics rows
TS_MIXIN_BENCH_DIAMOND_DEPTHS=30        # compile diamond rows (not taken from TS_MIXIN_BENCH_SIZES)
TS_MIXIN_BENCH_STATIC_COUNT=1           # own statics per mixin in the statics and diamond rows
TS_MIXIN_BENCH_COMPILE_PLANES=emit,source-view
TS_MIXIN_BENCH_COMPILE_TIMEOUT_MS=120000  # per tsc run; the row fails after it
TS_MIXIN_BENCH_PACKAGE_ROOT=<path>      # measure another built checkout (see above)
TS_MIXIN_BENCH_PRETRANSFORM=1           # adds compile rows over the PRE-TRANSFORMED fixture
TS_MIXIN_BENCH_PROPERTY_COUNT=1
TS_MIXIN_BENCH_PROPERTY_VISIBILITY=implicit|public
TS_MIXIN_BENCH_CONSTRUCTION=plain|base  # base: consumers extend Base and call .new(...)
TS_MIXIN_BENCH_DEP_MIN=1
TS_MIXIN_BENCH_DEP_MAX=3
TS_MIXIN_BENCH_DEP_WINDOW=8
TS_MIXIN_BENCH_EDIT_COUNT=8             # edits per edit-scenario sample
```

An empty size list (`TS_MIXIN_BENCH_STATICS_SIZES=`) turns those rows off.

`public` generates explicit `public` fields; `implicit` (default) generates the
same fields without an accessibility modifier. `base` construction makes
consumers extend `ts-mixin-class/base` and call `Consumer.new(...)`, exercising
the public-only construction config path.

`TS_MIXIN_BENCH_PRETRANSFORM=1` adds, for every base-chain compile scenario, two
rows compiled from the fixture's own TRANSFORMED (emit-plane) output with the
plugin stripped — isolating the checker cost of the generated shapes from the
transformer's cost: `…-pre-flat` (the shapes as emitted today) and
`…-pre-phantom` (the factory `base` parameter's instance intersection replaced
by a declared ancestors-only interface — the falsification harness for the
phantom idea; refuted, see the perf note in AGENTS.md).

`pnpm bench:ts-repro-members` runs the standalone, package-free repro of the
super-quadratic `addInheritedMembers` member-table cost behind the base-chain
curve (`bench/diagnostics/typescript-member-table-repro.ts`; knobs:
`TS_MEMBER_TABLE_REPRO_SIZES`, `TS_MEMBER_TABLE_REPRO_VARIANTS=core,full`,
`TS_MEMBER_TABLE_REPRO_TIMEOUT_MS`). Ready for an upstream report — see the
perf note in AGENTS.md.

Larger release-style run:

```bash
env TS_MIXIN_BENCH_SIZES=25,100,250 \
    TS_MIXIN_BENCH_TSSERVER_SIZES=25,100 \
    TS_MIXIN_BENCH_EDIT_SIZES=25,100 \
    TS_MIXIN_BENCH_DEP_WINDOW=24 \
    pnpm --silent run bench -- --full
```

## Layout

```
bench/
  index.ts                 # orchestrator: CLI flags, runs scenarios, renders report + Δ
  lib/                     # env config, paths, table rendering + baseline, tsserver session
  scenarios/               # one file per scenario
  fixtures/generator.ts    # generated multi-file projects for the end-to-end scenarios
  fixtures/generated/      # generated output (gitignored)
  results/                 # saved baselines (gitignored)
  diagnostics/             # upstream-bug repros, not perf scenarios (see bench:ts-repro)
```

`bench:ts-repro` runs `diagnostics/typescript-interface-repro.ts`, a standalone
reproduction of the upstream TypeScript issue worked around in
`src/transitive-heritage-workaround.ts`. It is not part of `pnpm run bench`.
