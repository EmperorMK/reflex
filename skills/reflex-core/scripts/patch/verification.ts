/**
 * Verification: allowlisted metric selection, failure counting, and
 * regression judgement against baseline.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { redactSecretsInText } from "../findings.ts";
import { ALLOWLISTED_METRICS, runAllowlistedMetric } from "../safety.ts";
import type { VerificationRun } from "./types.ts";

export function selectVerifyMetrics(project: string, explicit?: string[]): string[] {
  if (explicit && explicit.length > 0) {
    for (const name of explicit) {
      if (!(name in ALLOWLISTED_METRICS)) {
        throw new Error(
          `Metric "${name}" is not allowlisted. Allowed: ${Object.keys(ALLOWLISTED_METRICS).join(", ")}`,
        );
      }
    }
    return [...new Set(explicit)];
  }
  const metrics: string[] = [];
  let scripts: Record<string, string> = {};
  const pkgPath = join(project, "package.json");
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf-8")) as { scripts?: Record<string, string> };
      scripts = pkg.scripts ?? {};
    } catch {
      scripts = {};
    }
  }
  if (scripts.typecheck || existsSync(join(project, "tsconfig.json"))) metrics.push("typecheck");
  if (scripts.test || existsSync(join(project, "bunfig.toml"))) metrics.push("bun-test");
  return metrics;
}

export function countFailures(metric: string, output: string): number | null {
  if (metric === "bun-test") {
    const match = output.match(/(\d+)\s+fail\b/);
    return match ? parseInt(match[1], 10) : null;
  }
  if (metric === "typecheck") {
    const matches = output.match(/error TS\d+/g);
    return matches ? matches.length : null;
  }
  return null;
}

export function runVerification(metrics: string[], cwd: string, timeoutMs: number): VerificationRun[] {
  return metrics.map((metric) => {
    const result = runAllowlistedMetric(metric, cwd, timeoutMs);
    const output = `${result.stdout}\n${result.stderr}`;
    return {
      metric,
      status: result.status,
      timedOut: result.timedOut === true,
      failures: countFailures(metric, output),
      outputTail: redactSecretsInText(output.trim().slice(-800)),
    };
  });
}

/** Regression check: pass-to-fail, timeout, or measurable failure growth. */
export function verificationRegressed(
  baseline: VerificationRun[],
  after: VerificationRun[],
): string[] {
  const reasons: string[] = [];
  const afterByMetric = new Map(after.map((r) => [r.metric, r]));
  for (const base of baseline) {
    const next = afterByMetric.get(base.metric);
    if (!next) {
      reasons.push(`Verification metric ${base.metric} did not run after patch`);
      continue;
    }
    if (next.timedOut && !base.timedOut) {
      reasons.push(`Verification metric ${base.metric} timed out after patch`);
    }
    if (base.status === 0 && next.status !== 0) {
      reasons.push(`Verification metric ${base.metric} regressed: passed before, fails after`);
    } else if (
      base.failures !== null && next.failures !== null && next.failures > base.failures
    ) {
      reasons.push(
        `Verification metric ${base.metric} failures grew: ${base.failures} before, ${next.failures} after`,
      );
    }
  }
  return reasons;
}
