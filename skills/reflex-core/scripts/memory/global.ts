/**
 * Cross-project aggregate memory (Phase 5), opt-in per project.
 *
 * The global store (default ~/.reflex/memory/) holds aggregate
 * records only, built field by field from local outcomes through a
 * schema allowlist. It never contains file paths, repo names, remote
 * URLs, code, evidence, secret values, finding ids, suppression
 * reasons, or author names. What crosses the project boundary is:
 * rule id, category, severity band, outcome kind, rejection reason
 * class, codemod vs LLM source, model tier, blast-radius buckets,
 * a day-bucketed timestamp, and a salted hash of the project
 * identity. The salt lives in the global store directory (mode
 * 0600 where supported) so project keys are not reversible by
 * dictionary attack on repo names; it is never exported.
 *
 * Transfer is bounded and local-first: the global ranking
 * adjustment is capped at half the local cap, shrinks as local
 * history for the rule grows, decays with age, and shrinks toward
 * zero when contributing projects disagree. Suppression suggestions
 * are advisory only: they never suppress, never affect the gate or
 * score, and never appear for critical security rules.
 */
import { createHash, randomBytes } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import {
  CATEGORIES,
  SEVERITIES,
  type Category,
  type Finding,
  type Severity,
} from "../findings.ts";
import type {
  MemoryConfig,
  OutcomeKind,
  OutcomeRecord,
  ReasonClass,
  Suppression,
  SuppressionSuggestion,
} from "./types.ts";

export interface GlobalRecord {
  v: 1;
  /** Deterministic: hash of project key plus local outcome id. */
  id: string;
  /** Salted hash of the project identity. Never a name or path. */
  projectKey: string;
  /** Day-bucketed timestamp, YYYY-MM-DD. */
  day: string;
  rule: string;
  category?: Category;
  severity?: Severity;
  kind: OutcomeKind;
  reasonClass?: ReasonClass;
  /** Present only for explicit human suppressions. */
  signal?: "explicit-suppression";
  patchSource?: "codemod" | "llm" | "other";
  modelTier?: "small" | "large";
  blastFilesBucket?: string;
  blastLinesBucket?: string;
}

const KINDS = new Set<string>([
  "seen", "proposed", "applied", "rejected",
  "verified-resolved", "reappeared", "suppressed", "unsuppressed",
]);
const REASON_CLASSES = new Set<string>([
  "regression", "reviewer-veto", "conflict", "user-declined",
  "llm-unavailable", "verification", "other",
]);
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const KEY_RE = /^[0-9a-f]{16,64}$/;

/**
 * The schema allowlist, enforced on construction and on load: a
 * global record is rebuilt field by field, so unknown or
 * identifying fields can never ride along, even from a hand-edited
 * aggregates file. Returns null for records that fail validation.
 */
export function sanitizeGlobalRecord(raw: unknown): GlobalRecord | null {
  if (typeof raw !== "object" || raw === null) return null;
  const input = raw as Record<string, unknown>;
  if (input.v !== 1) return null;
  if (typeof input.id !== "string" || !KEY_RE.test(input.id)) return null;
  if (typeof input.projectKey !== "string" || !KEY_RE.test(input.projectKey)) return null;
  if (typeof input.day !== "string" || !DAY_RE.test(input.day)) return null;
  if (typeof input.rule !== "string" || input.rule.length === 0 || input.rule.length > 120) {
    return null;
  }
  if (typeof input.kind !== "string" || !KINDS.has(input.kind)) return null;
  const record: GlobalRecord = {
    v: 1,
    id: input.id,
    projectKey: input.projectKey,
    day: input.day,
    rule: input.rule,
    kind: input.kind as OutcomeKind,
  };
  if (typeof input.category === "string" && (CATEGORIES as string[]).includes(input.category)) {
    record.category = input.category as Category;
  }
  if (typeof input.severity === "string" && (SEVERITIES as string[]).includes(input.severity)) {
    record.severity = input.severity as Severity;
  }
  if (typeof input.reasonClass === "string" && REASON_CLASSES.has(input.reasonClass)) {
    record.reasonClass = input.reasonClass as ReasonClass;
  }
  if (input.signal === "explicit-suppression") record.signal = "explicit-suppression";
  if (input.patchSource === "codemod" || input.patchSource === "llm" || input.patchSource === "other") {
    record.patchSource = input.patchSource;
  }
  if (input.modelTier === "small" || input.modelTier === "large") {
    record.modelTier = input.modelTier;
  }
  if (typeof input.blastFilesBucket === "string" && /^[0-9+-]{1,8}$/.test(input.blastFilesBucket)) {
    record.blastFilesBucket = input.blastFilesBucket;
  }
  if (typeof input.blastLinesBucket === "string" && /^[0-9+-]{1,8}$/.test(input.blastLinesBucket)) {
    record.blastLinesBucket = input.blastLinesBucket;
  }
  return record;
}

function filesBucket(files: number): string {
  if (files <= 0) return "0";
  if (files === 1) return "1";
  if (files <= 5) return "2-5";
  return "6+";
}

function linesBucket(lines: number): string {
  if (lines <= 0) return "0";
  if (lines <= 50) return "1-50";
  if (lines <= 200) return "51-200";
  if (lines <= 400) return "201-400";
  return "400+";
}

function dayOf(ts: string): string {
  const day = ts.slice(0, 10);
  return DAY_RE.test(day) ? day : new Date().toISOString().slice(0, 10);
}

/**
 * Build the aggregate for one local outcome, field by field from
 * the allowlist. The local record is never copied: file, line,
 * finding id, evidence, and reason stay in the project.
 */
export function aggregateFromOutcome(
  outcome: OutcomeRecord,
  projectKey: string,
): GlobalRecord {
  const record: GlobalRecord = {
    v: 1,
    id: createHash("sha256").update(`${projectKey}|${outcome.id}`).digest("hex").slice(0, 32),
    projectKey,
    day: dayOf(outcome.ts),
    rule: outcome.rule,
    category: outcome.category,
    severity: outcome.severity,
    kind: outcome.kind,
  };
  if (outcome.kind === "rejected" && outcome.reasonClass) {
    record.reasonClass = outcome.reasonClass;
  }
  if (outcome.patchSource) record.patchSource = outcome.patchSource;
  if (outcome.modelTier) record.modelTier = outcome.modelTier;
  if (outcome.blastFiles !== undefined) record.blastFilesBucket = filesBucket(outcome.blastFiles);
  if (outcome.blastLines !== undefined) record.blastLinesBucket = linesBucket(outcome.blastLines);
  return record;
}

/**
 * Build the aggregate for an explicit human suppression (store
 * "explicit" or suppressions.md "file", rule target only). Reason,
 * author, and file scope never cross. Auto-suppressions do not
 * contribute a suppression signal.
 */
export function aggregateFromSuppression(
  suppression: Suppression,
  projectKey: string,
): GlobalRecord | null {
  if (suppression.targetType !== "rule") return null;
  if (suppression.source !== "explicit" && suppression.source !== "file") return null;
  if (!suppression.active) return null;
  const record: GlobalRecord = {
    v: 1,
    id: createHash("sha256")
      .update(`${projectKey}|suppression|${suppression.target}|${suppression.source}|${dayOf(suppression.createdAt)}`)
      .digest("hex")
      .slice(0, 32),
    projectKey,
    day: dayOf(suppression.createdAt),
    rule: suppression.target,
    kind: "suppressed",
    signal: "explicit-suppression",
  };
  if (suppression.category) record.category = suppression.category;
  if (suppression.severity) record.severity = suppression.severity;
  return record;
}

/**
 * Normalize a git remote URL for identity hashing: strip
 * credentials, unify scp-style and URL forms, lowercase host and
 * path, drop a trailing .git. The normalized form is hashed with
 * the salt and never stored.
 */
export function normalizeRemoteUrl(raw: string): string {
  let url = raw.trim();
  const scp = /^[^@/:]+@([^/:]+):(.+)$/.exec(url);
  if (scp && !url.includes("://")) {
    url = `${scp[1]}/${scp[2]}`;
  } else {
    url = url.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "");
    url = url.replace(/^[^@/]+@/, "");
  }
  url = url.replace(/\/+$/, "").replace(/\.git$/i, "");
  return url.toLowerCase();
}

/**
 * Project identity string for hashing: the normalized origin
 * remote when the project is a git checkout with one, else the
 * canonical project path. Read from .git/config directly; no
 * subprocess, no target code execution.
 */
export function projectIdentity(project: string): string {
  const root = resolve(project);
  try {
    let gitDir = join(root, ".git");
    if (existsSync(gitDir) && !statSync(gitDir).isDirectory()) {
      // Worktree/submodule pointer file: "gitdir: <path>".
      const match = /^gitdir:\s*(.+)$/m.exec(readFileSync(gitDir, "utf-8"));
      if (match) {
        gitDir = isAbsolute(match[1].trim()) ? match[1].trim() : resolve(root, match[1].trim());
      }
    }
    const configPath = join(gitDir, "config");
    if (existsSync(configPath)) {
      const text = readFileSync(configPath, "utf-8");
      const section = /\[remote\s+"origin"\]([^[]*)/.exec(text);
      const url = section ? /^\s*url\s*=\s*(.+)$/m.exec(section[1]) : null;
      if (url) return `remote:${normalizeRemoteUrl(url[1])}`;
    }
  } catch {
    // Identity falls back to the canonical path.
  }
  return `path:${root}`;
}

export function expandGlobalPath(path: string): string {
  if (path === "~") return homedir();
  if (path.startsWith("~/")) return join(homedir(), path.slice(2));
  return resolve(path);
}

export interface GlobalRuleStats {
  rule: string;
  category: Category | null;
  projects: number;
  seen: number;
  proposed: number;
  applied: number;
  verifiedResolved: number;
  reappeared: number;
  vetoOrDeclined: number;
  otherRejected: number;
  declinedProjects: number;
  suppressedProjects: number;
  codemodApplied: number;
  llmApplied: number;
  /** verifiedResolved / (verifiedResolved + vetoOrDeclined), or null. */
  precision: number | null;
}

export function globalRuleStats(records: GlobalRecord[]): GlobalRuleStats[] {
  const byRule = new Map<string, GlobalRecord[]>();
  for (const record of records) {
    const list = byRule.get(record.rule) ?? [];
    list.push(record);
    byRule.set(record.rule, list);
  }
  const stats: GlobalRuleStats[] = [];
  for (const [rule, list] of byRule) {
    const declined = new Set<string>();
    const suppressed = new Set<string>();
    const entry: GlobalRuleStats = {
      rule,
      category: list.find((r) => r.category)?.category ?? null,
      projects: new Set(list.map((r) => r.projectKey)).size,
      seen: 0, proposed: 0, applied: 0, verifiedResolved: 0, reappeared: 0,
      vetoOrDeclined: 0, otherRejected: 0,
      declinedProjects: 0, suppressedProjects: 0,
      codemodApplied: 0, llmApplied: 0, precision: null,
    };
    for (const record of list) {
      if (record.kind === "seen") entry.seen += 1;
      else if (record.kind === "proposed") entry.proposed += 1;
      else if (record.kind === "applied") {
        entry.applied += 1;
        if (record.patchSource === "codemod") entry.codemodApplied += 1;
        if (record.patchSource === "llm") entry.llmApplied += 1;
      } else if (record.kind === "verified-resolved") entry.verifiedResolved += 1;
      else if (record.kind === "reappeared") entry.reappeared += 1;
      else if (record.kind === "rejected") {
        if (record.reasonClass === "reviewer-veto" || record.reasonClass === "user-declined") {
          entry.vetoOrDeclined += 1;
          if (record.reasonClass === "user-declined") declined.add(record.projectKey);
        } else {
          entry.otherRejected += 1;
        }
      } else if (record.kind === "suppressed" && record.signal === "explicit-suppression") {
        suppressed.add(record.projectKey);
      }
    }
    entry.declinedProjects = declined.size;
    entry.suppressedProjects = suppressed.size;
    const denominator = entry.verifiedResolved + entry.vetoOrDeclined;
    entry.precision = denominator > 0 ? entry.verifiedResolved / denominator : null;
    stats.push(entry);
  }
  stats.sort((a, b) => (a.rule < b.rule ? -1 : 1));
  return stats;
}

/** Decay weight for a day-bucketed record. */
export function decayWeight(day: string, now: Date, decayDays: number): number {
  const then = Date.parse(`${day}T00:00:00Z`);
  if (!Number.isFinite(then)) return 0;
  const ageDays = (now.getTime() - then) / 86_400_000;
  if (ageDays <= decayDays) return 1;
  if (ageDays <= 2 * decayDays) return 0.5;
  return 0;
}

/**
 * Bounded ranking transfer from other projects for one finding.
 *
 *   raw = same coefficients as local learning over decay-weighted
 *         counts for the rule in other projects
 *   conflict shrink: when weighted resolved-plus-reappeared (P)
 *         and weighted veto-or-declined (N) are both at least 2,
 *         multiply by 1 - min(P, N) / max(P, N), so evenly split
 *         projects cancel instead of picking a winner
 *   local dominance: multiply by 1 / (1 + localSignal), where
 *         localSignal is this project's relevant outcome count
 *         for the rule, so local evidence quickly takes over
 *   adjustment = clamp(raw * shrink * dominance,
 *                      -cap, +cap),
 *         cap = min(globalInfluence, rankingInfluence / 2)
 */
export function globalRankingAdjustment(
  records: GlobalRecord[],
  finding: Finding,
  config: MemoryConfig,
  ownProjectKey: string | null,
  localSignal: number,
  now: Date,
): number {
  if (!config.enabled || !config.crossProject) return 0;
  const cap = Math.min(config.globalInfluence, config.rankingInfluence / 2);
  if (cap <= 0) return 0;
  let resolved = 0;
  let reappeared = 0;
  let applied = 0;
  let vetoDeclined = 0;
  let otherRejected = 0;
  for (const record of records) {
    if (record.rule !== finding.rule) continue;
    if (ownProjectKey !== null && record.projectKey === ownProjectKey) continue;
    const weight = decayWeight(record.day, now, config.globalDecayDays);
    if (weight === 0) continue;
    if (record.kind === "verified-resolved") resolved += weight;
    else if (record.kind === "reappeared") reappeared += weight;
    else if (record.kind === "applied") applied += weight;
    else if (record.kind === "rejected") {
      if (record.reasonClass === "reviewer-veto" || record.reasonClass === "user-declined") {
        vetoDeclined += weight;
      } else {
        otherRejected += weight;
      }
    }
  }
  const raw =
    1.5 * Math.min(resolved, 2) +
    1.0 * Math.min(reappeared, 2) +
    0.5 * Math.min(applied, 2) -
    1.5 * Math.min(vetoDeclined, 3) -
    0.5 * Math.min(otherRejected, 2);
  const positive = resolved + reappeared;
  const negative = vetoDeclined;
  const shrink =
    positive >= 2 && negative >= 2
      ? 1 - Math.min(positive, negative) / Math.max(positive, negative)
      : 1;
  const dominance = 1 / (1 + Math.max(0, localSignal));
  const adjusted = raw * shrink * dominance;
  return Math.max(-cap, Math.min(cap, adjusted));
}

/**
 * Suppression suggestions for the given findings: rules declined or
 * explicitly suppressed in at least suggestionThreshold other
 * projects. Never for critical security findings, never when the
 * rule is already suppressed locally (the caller filters those and
 * dismissals). Advisory only.
 */
export function suppressionSuggestions(
  records: GlobalRecord[],
  findings: Finding[],
  config: MemoryConfig,
  ownProjectKey: string | null,
): SuppressionSuggestion[] {
  if (!config.enabled || !config.crossProject) return [];
  const criticalRules = new Set(
    findings
      .filter((f) => f.category === "security" && f.severity === "critical")
      .map((f) => f.rule),
  );
  const byRule = new Map<string, Finding>();
  for (const finding of findings) {
    if (criticalRules.has(finding.rule)) continue;
    if (!byRule.has(finding.rule)) byRule.set(finding.rule, finding);
  }
  const suggestions: SuppressionSuggestion[] = [];
  for (const [rule, finding] of byRule) {
    const declined = new Set<string>();
    const suppressed = new Set<string>();
    for (const record of records) {
      if (record.rule !== rule) continue;
      if (ownProjectKey !== null && record.projectKey === ownProjectKey) continue;
      if (record.kind === "rejected" && record.reasonClass === "user-declined") {
        declined.add(record.projectKey);
      } else if (record.kind === "suppressed" && record.signal === "explicit-suppression") {
        suppressed.add(record.projectKey);
      }
    }
    const projects = new Set([...declined, ...suppressed]).size;
    if (projects < config.suggestionThreshold) continue;
    suggestions.push({
      rule,
      category: finding.category,
      projects,
      declinedProjects: declined.size,
      suppressedProjects: suppressed.size,
      command: `reflex memory suppress ${rule} --reason "..."`,
    });
  }
  suggestions.sort((a, b) => b.projects - a.projects || (a.rule < b.rule ? -1 : 1));
  return suggestions;
}

/**
 * One bounded line of cross-project context for a specialist
 * prompt, or empty when there is nothing relevant. Counts and
 * precision only; no project-identifying detail.
 */
export function globalHistoryLine(
  records: GlobalRecord[],
  category: Category,
  findings: Finding[],
  ownProjectKey: string | null,
): string {
  const rules = new Set(
    findings.filter((f) => f.category === category).map((f) => f.rule),
  );
  if (rules.size === 0) return "";
  const relevant = records.filter(
    (r) => rules.has(r.rule) && r.projectKey !== ownProjectKey,
  );
  if (relevant.length === 0) return "";
  const parts: string[] = [];
  for (const stats of globalRuleStats(relevant)) {
    const precision =
      stats.precision === null ? "precision unknown" : `precision ${stats.precision.toFixed(2)}`;
    parts.push(
      `${stats.rule}: ${precision} across ${stats.projects} other project(s), ` +
        `${stats.verifiedResolved} verified-resolved, ${stats.vetoOrDeclined} vetoed/declined`,
    );
  }
  if (parts.length === 0) return "";
  return `Cross-project history (aggregate, opt-in): ${parts.join("; ")}.`;
}

export class GlobalMemoryStore {
  readonly dir: string;
  readonly aggregatesPath: string;
  readonly digestPath: string;
  readonly saltPath: string;
  records: GlobalRecord[] = [];
  corruptLines = 0;
  private salt: string | null = null;

  constructor(globalPath: string) {
    this.dir = expandGlobalPath(globalPath);
    this.aggregatesPath = join(this.dir, "aggregates.jsonl");
    this.digestPath = join(this.dir, "MEMORY.md");
    this.saltPath = join(this.dir, "salt");
    this.load();
  }

  static open(globalPath: string): GlobalMemoryStore {
    return new GlobalMemoryStore(globalPath);
  }

  get exists(): boolean {
    return existsSync(this.aggregatesPath) || existsSync(this.saltPath);
  }

  private load(): void {
    this.records = [];
    this.corruptLines = 0;
    this.salt = null;
    try {
      if (existsSync(this.saltPath)) {
        const salt = readFileSync(this.saltPath, "utf-8").trim();
        if (/^[0-9a-f]{32,}$/.test(salt)) this.salt = salt;
      }
    } catch {
      this.salt = null;
    }
    if (!existsSync(this.aggregatesPath)) return;
    let text: string;
    try {
      text = readFileSync(this.aggregatesPath, "utf-8");
    } catch {
      return;
    }
    const seen = new Set<string>();
    for (const line of text.split("\n")) {
      if (line.trim() === "") continue;
      try {
        const record = sanitizeGlobalRecord(JSON.parse(line));
        if (!record || seen.has(record.id)) {
          if (!record) this.corruptLines += 1;
          continue;
        }
        seen.add(record.id);
        this.records.push(record);
      } catch {
        this.corruptLines += 1;
      }
    }
  }

  /**
   * Salted project key, or null when no salt exists yet (nothing
   * has ever been contributed). Reading never creates the salt.
   */
  projectKey(project: string): string | null {
    if (this.salt === null) return null;
    return createHash("sha256")
      .update(`${this.salt}|${projectIdentity(project)}`)
      .digest("hex")
      .slice(0, 32);
  }

  /**
   * Salted project key for writing: creates the store directory
   * and salt (mode 0600 where supported) on first opt-in write.
   */
  projectKeyForWrite(project: string): string {
    if (this.salt === null) {
      mkdirSync(this.dir, { recursive: true });
      const salt = randomBytes(32).toString("hex");
      writeFileSync(this.saltPath, `${salt}\n`, { mode: 0o600 });
      try {
        chmodSync(this.saltPath, 0o600);
      } catch {
        // Mode is best-effort on platforms without POSIX modes.
      }
      this.salt = salt;
    }
    const key = this.projectKey(project);
    if (key === null) throw new Error("global memory salt unavailable");
    return key;
  }

  /** Append aggregates, idempotent by id. Returns how many were new. */
  append(records: GlobalRecord[]): number {
    const known = new Set(this.records.map((r) => r.id));
    const fresh: GlobalRecord[] = [];
    for (const candidate of records) {
      const record = sanitizeGlobalRecord(candidate);
      if (!record || known.has(record.id)) continue;
      known.add(record.id);
      fresh.push(record);
    }
    if (fresh.length === 0) return 0;
    mkdirSync(this.dir, { recursive: true });
    appendFileSync(
      this.aggregatesPath,
      fresh.map((record) => JSON.stringify(record)).join("\n") + "\n",
    );
    this.records.push(...fresh);
    this.refreshDigest();
    return fresh.length;
  }

  status(): {
    dir: string;
    digestPath: string;
    exists: boolean;
    records: number;
    projects: number;
    corruptLines: number;
    byKind: Record<string, number>;
    rules: GlobalRuleStats[];
  } {
    const byKind: Record<string, number> = {};
    for (const record of this.records) {
      byKind[record.kind] = (byKind[record.kind] ?? 0) + 1;
    }
    return {
      dir: this.dir,
      digestPath: this.digestPath,
      exists: this.exists,
      records: this.records.length,
      projects: new Set(this.records.map((r) => r.projectKey)).size,
      corruptLines: this.corruptLines,
      byKind,
      rules: globalRuleStats(this.records),
    };
  }

  /** Export aggregates. The salt is never exported. */
  exportData(): {
    version: 1;
    exportedAt: string;
    records: GlobalRecord[];
    corruptLines: number;
  } {
    return {
      version: 1,
      exportedAt: new Date().toISOString(),
      records: this.records,
      corruptLines: this.corruptLines,
    };
  }

  renderDigest(generatedAt: string = new Date().toISOString()): string {
    const status = this.status();
    const lines: string[] = [
      "# Reflex cross-project memory digest",
      "",
      "> Generated by Reflex from the global aggregate store. Do not hand-edit:",
      "> edits are overwritten on the next contribution. The source of truth is",
      "> `aggregates.jsonl` beside this file. Records are aggregates only:",
      "> rule, category, severity band, outcome kind, day, and a salted project",
      "> hash. No paths, repo names, code, evidence, reasons, or authors.",
      "",
      `Generated: ${generatedAt}`,
      "",
      "## Store",
      "",
    ];
    if (status.records === 0) {
      lines.push(
        "Global memory is empty: no project has contributed aggregates yet.",
        "Opt a project in with memory.crossProject or --cross-project.",
        "",
      );
    } else {
      lines.push(
        `- Aggregate records: ${status.records} from ${status.projects} project(s)`,
      );
      for (const [kind, count] of Object.entries(status.byKind).sort()) {
        lines.push(`- ${kind}: ${count}`);
      }
      if (status.corruptLines > 0) {
        lines.push(`- Corrupt lines skipped: ${status.corruptLines}`);
      }
      lines.push(
        "",
        "## Per-rule precision across projects",
        "",
        "Precision is verified-resolved / (verified-resolved + vetoed or declined).",
        "Transferred ranking influence decays: full weight inside the decay",
        "window, half up to twice the window, zero after. Projects that",
        "disagree shrink the transfer toward zero instead of picking a winner.",
        "",
        "| Rule | Category | Projects | Resolved | Vetoed/declined | Declined in | Suppressed in | Precision |",
        "|---|---|---|---|---|---|---|---|",
      );
      for (const stats of status.rules) {
        lines.push(
          `| ${stats.rule} | ${stats.category ?? "unknown"} | ${stats.projects} | ` +
            `${stats.verifiedResolved} | ${stats.vetoOrDeclined} | ${stats.declinedProjects} | ` +
            `${stats.suppressedProjects} | ` +
            `${stats.precision === null ? "n/a" : stats.precision.toFixed(2)} |`,
        );
      }
      lines.push("");
    }
    return `${lines.join("\n").trimEnd()}\n`;
  }

  refreshDigest(): boolean {
    try {
      mkdirSync(this.dir, { recursive: true });
      const tmp = `${this.digestPath}.tmp-${process.pid}`;
      writeFileSync(tmp, this.renderDigest());
      renameSync(tmp, this.digestPath);
      return true;
    } catch {
      return false;
    }
  }

  /** Remove one project's contributions by key. Returns rows removed. */
  forgetProject(projectKey: string): number {
    const kept = this.records.filter((r) => r.projectKey !== projectKey);
    const removed = this.records.length - kept.length;
    if (removed === 0) return 0;
    mkdirSync(this.dir, { recursive: true });
    const tmp = `${this.aggregatesPath}.tmp-${process.pid}`;
    writeFileSync(
      tmp,
      kept.map((record) => JSON.stringify(record)).join("\n") + (kept.length ? "\n" : ""),
    );
    renameSync(tmp, this.aggregatesPath);
    this.records = kept;
    this.refreshDigest();
    return removed;
  }

  /** Delete the whole global store, salt included. */
  forget(): void {
    const dir = resolve(this.dir);
    if (dir === "/" || dir === homedir() || dir.length < 8) {
      throw new Error(`Refusing to delete suspicious global memory path: ${dir}`);
    }
    rmSync(dir, { recursive: true, force: true });
    this.records = [];
    this.corruptLines = 0;
    this.salt = null;
  }
}
