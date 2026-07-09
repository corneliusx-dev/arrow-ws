/**
 * Measurement primitives shared by every scenario: a latency histogram, a
 * resident-memory sampler for the server process, and small formatting helpers
 * for the results table.
 *
 * @packageDocumentation
 */

/** Summary statistics for a set of samples (all in the sample's own unit). */
export interface Stats {
  /** Number of samples recorded. */
  count: number;
  min: number;
  mean: number;
  /** Median. */
  p50: number;
  p95: number;
  p99: number;
  max: number;
}

/**
 * A fixed-nothing histogram: keeps every sample and computes exact percentiles on
 * demand. Fine for benchmark run sizes (tens of thousands of samples); swap for a
 * streaming HDR histogram only if a run records millions.
 */
export class Histogram {
  private readonly samples: number[] = [];

  /** Record one observation (e.g. a latency in milliseconds). */
  record(value: number): void {
    this.samples.push(value);
  }

  /** How many observations have been recorded. */
  get count(): number {
    return this.samples.length;
  }

  /** Exact percentile in `[0, 100]` using nearest-rank on the sorted samples. */
  private percentile(sorted: number[], p: number): number {
    if (sorted.length === 0) return NaN;
    const rank = Math.ceil((p / 100) * sorted.length);
    const index = Math.min(sorted.length - 1, Math.max(0, rank - 1));
    return sorted[index]!;
  }

  /** Compute the full {@link Stats} summary. Returns zeros when empty. */
  stats(): Stats {
    if (this.samples.length === 0) {
      return { count: 0, min: 0, mean: 0, p50: 0, p95: 0, p99: 0, max: 0 };
    }
    const sorted = [...this.samples].sort((a, b) => a - b);
    const sum = sorted.reduce((acc, v) => acc + v, 0);
    return {
      count: sorted.length,
      min: sorted[0]!,
      mean: sum / sorted.length,
      p50: this.percentile(sorted, 50),
      p95: this.percentile(sorted, 95),
      p99: this.percentile(sorted, 99),
      max: sorted[sorted.length - 1]!,
    };
  }
}

/**
 * Sample a process's resident set size (RSS) in megabytes.
 *
 * Reads `/proc/<pid>/statm`, so it works on Linux and WSL2 — where the
 * publishable benchmarks are meant to run — and returns `null` elsewhere (e.g.
 * native Windows or macOS) rather than a misleading number. This is why the
 * README steers local runs to WSL2.
 *
 * @param pid - The server process id (the harness runs each server in its own
 *   subprocess, so this is the server's memory only, uncontaminated by the load
 *   generator).
 * @returns RSS in MiB, or `null` if it cannot be read on this platform.
 */
export async function sampleRssMb(pid: number): Promise<number | null> {
  try {
    const statm = await Bun.file(`/proc/${pid}/statm`).text();
    const residentPages = Number(statm.trim().split(/\s+/)[1]);
    if (!Number.isFinite(residentPages)) return null;
    // statm reports pages; Linux page size is 4 KiB.
    return (residentPages * 4096) / (1024 * 1024);
  } catch {
    return null;
  }
}

/** Round to `digits` decimals, returning `"—"` for `null`/`NaN`. */
export function fmt(value: number | null | undefined, digits = 2): string {
  if (value === null || value === undefined || Number.isNaN(value)) return "—";
  return value.toFixed(digits);
}

/**
 * Render rows as a monospace table. `columns` are `[header, width]` pairs; each
 * row is looked up by header key.
 */
export function table(
  columns: Array<[key: string, width: number]>,
  rows: Array<Record<string, string>>,
): string {
  const line = (cells: string[]): string =>
    cells.map((c, i) => c.padEnd(columns[i]![1])).join("  ");
  const header = line(columns.map(([k]) => k));
  const rule = line(columns.map(([, w]) => "-".repeat(w)));
  const body = rows.map((r) => line(columns.map(([k]) => r[k] ?? "")));
  return [header, rule, ...body].join("\n");
}
