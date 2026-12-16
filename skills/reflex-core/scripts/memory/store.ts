/**
 * Append-only outcome store (Phase 4).
 *
 * Layout under the project (default .reflex/memory/):
 *   outcomes.jsonl  one JSON object per line, the source of truth
 *   index.json      derived counts, rebuilt from the log on open
 *   MEMORY.md       generated digest, rewritten when outcomes change
 *
 * Human suppression decisions live in suppressions.md at the
 * project root (configurable), committable and reviewable in PRs,
 * deliberately not under gitignored .reflex/. Events are JSONL
 * because append, parse, and dedupe want a log; decisions are
 * markdown because humans author and review them.
 *
 * The store is local, inspectable, and deletable (reflex memory
 * forget --yes, or rm -rf .reflex/memory). A corrupt line is skipped
 * with a warning count, never a crash. Receipt ingestion is
 * idempotent by receipt id plus deterministic outcome ids.
 */
import { createHash, randomUUID } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import {
  redactSecretsInText,
  type Category,
  type Finding,
  type Severity,
} from "../findings.ts";
import type { PatchReceipt } from "../patch/types.ts";
import { historyDigest, rankingAdjustment, vetoDeclineCount } from "./learning.ts";
import {
  aggregateFromOutcome,
  aggregateFromSuppression,
  expandGlobalPath,
  globalHistoryLine,
  globalRankingAdjustment,
  globalRuleStats,
  GlobalMemoryStore,
  suppressionSuggestions,
  type GlobalRecord,
} from "./global.ts";
import {
  parseSuppressionsMarkdown,
  renderMemoryDigest,
  type SuppressionFileError,
} from "./markdown.ts";
import {
  resolveMemoryConfig,
  type MemoryConfig,
  type MemoryConfigOverrides,
  type MemoryIndex,
  type OutcomeKind,
  type OutcomeRecord,
  type OutcomeSource,
  type ReasonClass,
  type StoreLine,
  type SuggestionDismissal,
  type Suppression,
  type SuppressionSuggestion,
} from "./types.ts";

export interface SuppressedFinding {
  finding: Finding;
  suppression: Suppression;
}

export interface PartitionResult {
  active: Finding[];
  suppressed: SuppressedFinding[];
  /** Auto-suppressions created by this partition call. */
  autoCreated: Suppression[];
  /** suppressions.md parse errors; those entries were not applied. */
  suppressionFileErrors: SuppressionFileError[];
}

export interface OpenMemoryOptions {
  config?: MemoryConfigOverrides;
  env?: NodeJS.ProcessEnv;
  /** Artifact dir receipts live in; defaults to <project>/.reflex. */
  artifactDir?: string;
  /** Ingest existing receipts on open. Default true. */
  ingest?: boolean;
  /** Read-only: never create directories or append. */
  readOnly?: boolean;
  now?: () => Date;
}

interface SwarmReceiptLike {
  id: string;
  agents?: Array<{
    role: string;
    tier?: string;
    outcome: string;
    skipKind?: string;
    reasons?: string[];
    findings?: Array<{
      id: string; rule: string; severity: Severity; file: string; line: number;
    }>;
    patchReceiptPath?: string | null;
  }>;
}

function hashId(parts: string[]): string {
  return createHash("sha256").update(parts.join("|")).digest("hex").slice(0, 16);
}

export function classifyRejection(reasons: string[]): ReasonClass {
  const text = reasons.join(" ").toLowerCase();
  if (text.includes("veto")) return "reviewer-veto";
  if (text.includes("conflict")) return "conflict";
  if (text.includes("llm call failed") || text.includes("no llm") || text.includes("llm unavailable")) {
    return "llm-unavailable";
  }
  if (text.includes("regress") || text.includes("verification") || text.includes("baseline")) {
    return "regression";
  }
  if (text.includes("declined") || text.includes("user")) return "user-declined";
  return "other";
}

/** Legacy stores wrote source "user"; the label is now "explicit". */
function normalizeSuppression(suppression: Suppression): Suppression {
  const source = suppression.source as string;
  return source === "user" ? { ...suppression, source: "explicit" } : suppression;
}

export class MemoryStore {
  readonly project: string;
  readonly dir: string;
  readonly outcomesPath: string;
  readonly indexPath: string;
  readonly digestPath: string;
  readonly suppressionsPath: string;
  readonly artifactDir: string;
  readonly config: MemoryConfig;
  outcomes: OutcomeRecord[] = [];
  /** Store suppressions (explicit and auto), latest per id. */
  suppressions: Suppression[] = [];
  /** Valid suppressions.md entries, re-read on open and reload. */
  fileSuppressions: Suppression[] = [];
  suppressionFileErrors: SuppressionFileError[] = [];
  /** Dismissed cross-project suppression suggestions (Phase 5). */
  dismissals: SuggestionDismissal[] = [];
  /** Last digest write failure, if any. Never fails a run. */
  digestWarning: string | null = null;
  /** Last cross-project contribution failure, if any. Warns only. */
  contributionWarning: string | null = null;
  private global: GlobalMemoryStore | null = null;
  private cachedProjectKey: string | null | undefined;
  ingested = new Set<string>();
  corruptLines = 0;
  private readonly readOnly: boolean;
  private readonly nowFn: () => Date;

  private constructor(project: string, options: OpenMemoryOptions) {
    this.project = resolve(project);
    this.config = resolveMemoryConfig(options.config ?? {}, options.env ?? process.env);
    this.artifactDir = resolve(options.artifactDir ?? join(this.project, ".reflex"));
    // A custom artifact dir keeps its memory alongside its receipts,
    // unless the store path was configured explicitly.
    const explicitPath =
      options.config?.storePath !== undefined ||
      (options.env ?? process.env).REFLEX_MEMORY_PATH !== undefined;
    this.dir = explicitPath
      ? isAbsolute(this.config.storePath)
        ? this.config.storePath
        : resolve(this.project, this.config.storePath)
      : options.artifactDir
        ? join(this.artifactDir, "memory")
        : resolve(this.project, this.config.storePath);
    this.outcomesPath = join(this.dir, "outcomes.jsonl");
    this.indexPath = join(this.dir, "index.json");
    this.digestPath = join(this.dir, "MEMORY.md");
    this.suppressionsPath = isAbsolute(this.config.suppressionsPath)
      ? this.config.suppressionsPath
      : resolve(this.project, this.config.suppressionsPath);
    this.readOnly = options.readOnly === true;
    this.nowFn = options.now ?? (() => new Date());
    this.load();
    this.loadSuppressionsFile();
    if (this.config.enabled && !this.readOnly && options.ingest !== false) {
      this.ingestReceipts();
    }
    // Opt-in projects contribute their suppressions.md decisions as
    // aggregates (rule only, never reason/author/file). Idempotent.
    if (this.crossProjectEnabled && !this.readOnly) {
      this.contributeSuppressions(this.fileSuppressions);
    }
    // Keep the generated digest current when a store or a
    // suppressions.md already exists. An empty project stays empty:
    // opening memory never creates files from nothing.
    if (
      this.config.enabled &&
      !this.readOnly &&
      (existsSync(this.outcomesPath) || existsSync(this.suppressionsPath))
    ) {
      this.refreshDigest();
    }
  }

  static open(project: string, options: OpenMemoryOptions = {}): MemoryStore {
    return new MemoryStore(project, options);
  }

  get enabled(): boolean {
    return this.config.enabled;
  }

  /** Cross-project learning is opt-in; off means Phase 4 exactly. */
  get crossProjectEnabled(): boolean {
    return this.config.enabled && this.config.crossProject;
  }

  /**
   * The global aggregate store, opened lazily and only when this
   * project opted in. When cross-project is off this returns null
   * and the global store is neither read nor written.
   */
  globalStore(): GlobalMemoryStore | null {
    if (!this.crossProjectEnabled) return null;
    if (this.global === null) {
      this.global = GlobalMemoryStore.open(this.config.globalPath);
    }
    return this.global;
  }

  /** This project's salted key, or null before any contribution. */
  projectKey(): string | null {
    if (this.cachedProjectKey === undefined) {
      this.cachedProjectKey =
        this.globalStore()?.projectKey(this.project) ?? null;
    }
    return this.cachedProjectKey;
  }

  private contribute(records: GlobalRecord[]): number {
    const global = this.globalStore();
    if (!global || this.readOnly || records.length === 0) return 0;
    try {
      const added = global.append(records);
      this.contributionWarning = null;
      return added;
    } catch (error) {
      this.contributionWarning =
        `cross-project contribution failed: ` +
        (error instanceof Error ? error.message : String(error));
      console.error(`Warning: ${this.contributionWarning}`);
      return 0;
    }
  }

  private contributeOutcome(record: OutcomeRecord): void {
    const global = this.globalStore();
    if (!global || this.readOnly) return;
    try {
      const key = global.projectKeyForWrite(this.project);
    this.cachedProjectKey = key;
      this.contribute([aggregateFromOutcome(record, key)]);
    } catch (error) {
      this.contributionWarning =
        `cross-project contribution failed: ` +
        (error instanceof Error ? error.message : String(error));
      console.error(`Warning: ${this.contributionWarning}`);
    }
  }

  private contributeSuppressions(suppressions: Suppression[]): number {
    const global = this.globalStore();
    if (!global || this.readOnly || suppressions.length === 0) return 0;
    try {
      const key = global.projectKeyForWrite(this.project);
    this.cachedProjectKey = key;
      const records = suppressions
        .map((suppression) => aggregateFromSuppression(suppression, key))
        .filter((record): record is GlobalRecord => record !== null);
      return this.contribute(records);
    } catch (error) {
      this.contributionWarning =
        `cross-project contribution failed: ` +
        (error instanceof Error ? error.message : String(error));
      console.error(`Warning: ${this.contributionWarning}`);
      return 0;
    }
  }

  /** Contribute suppressions.md decisions as aggregates (opt-in). */
  contributeFileSuppressions(): number {
    if (!this.crossProjectEnabled || this.readOnly) return 0;
    return this.contributeSuppressions(this.fileSuppressions);
  }

  /**
   * Backfill: contribute all existing local history once.
   * Idempotent by deterministic aggregate id, so re-running adds
   * nothing. Requires the project to have opted in.
   */
  contributeAll(): { contributed: number; alreadyPresent: number } {
    const global = this.globalStore();
    if (!global) return { contributed: 0, alreadyPresent: 0 };
    const key = global.projectKeyForWrite(this.project);
    this.cachedProjectKey = key;
    const records: GlobalRecord[] = [
      ...this.outcomes.map((outcome) => aggregateFromOutcome(outcome, key)),
      ...[...this.suppressions, ...this.fileSuppressions]
        .map((suppression) => aggregateFromSuppression(suppression, key))
        .filter((record): record is GlobalRecord => record !== null),
    ];
    const contributed = this.contribute(records);
    return { contributed, alreadyPresent: records.length - contributed };
  }

  crossProjectStatus(): {
    enabled: boolean;
    globalPath: string;
    contributes: boolean;
    reads: boolean;
    projectKey: string | null;
    globalRecords: number;
    globalProjects: number;
    globalCorruptLines: number;
    contributionWarning: string | null;
  } {
    const global = this.globalStore();
    const status = global?.status();
    return {
      enabled: this.crossProjectEnabled,
      globalPath: expandGlobalPath(this.config.globalPath),
      contributes: this.crossProjectEnabled && !this.readOnly,
      reads: this.crossProjectEnabled,
      projectKey: this.projectKey(),
      globalRecords: status?.records ?? 0,
      globalProjects: status?.projects ?? 0,
      globalCorruptLines: status?.corruptLines ?? 0,
      contributionWarning: this.contributionWarning,
    };
  }

  now(): Date {
    return this.nowFn();
  }

  private load(): void {
    this.outcomes = [];
    this.suppressions = [];
    this.dismissals = [];
    this.ingested = new Set();
    this.corruptLines = 0;
    if (!existsSync(this.outcomesPath)) return;
    let text: string;
    try {
      text = readFileSync(this.outcomesPath, "utf-8");
    } catch {
      return;
    }
    const suppressionById = new Map<string, Suppression>();
    for (const line of text.split("\n")) {
      if (line.trim() === "") continue;
      try {
        const parsed = JSON.parse(line) as StoreLine;
        if (parsed.type === "outcome" && parsed.record?.id) {
          this.outcomes.push(parsed.record);
        } else if (parsed.type === "suppression" && parsed.suppression?.id) {
          suppressionById.set(parsed.suppression.id, normalizeSuppression(parsed.suppression));
        } else if (parsed.type === "ingested" && parsed.receiptId) {
          this.ingested.add(parsed.receiptId);
        } else if (parsed.type === "suggestion-dismissal" && parsed.dismissal?.rule) {
          this.dismissals.push(parsed.dismissal);
        } else {
          this.corruptLines += 1;
        }
      } catch {
        this.corruptLines += 1;
      }
    }
    this.suppressions = [...suppressionById.values()];
  }

  /**
   * Read suppressions.md (project root by default). Valid entries
   * merge with store suppressions; malformed entries are recorded
   * as parse errors and never applied. Disabled memory (--no-memory)
   * ignores the file too, reproducing Phase 3 exactly.
   */
  loadSuppressionsFile(): void {
    this.fileSuppressions = [];
    this.suppressionFileErrors = [];
    if (!this.config.enabled || !existsSync(this.suppressionsPath)) return;
    try {
      const text = readFileSync(this.suppressionsPath, "utf-8");
      let createdAt: string | undefined;
      try {
        createdAt = statSync(this.suppressionsPath).mtime.toISOString();
      } catch {
        createdAt = undefined;
      }
      const parsed = parseSuppressionsMarkdown(text, { createdAt });
      this.fileSuppressions = parsed.suppressions;
      this.suppressionFileErrors = parsed.errors;
    } catch (error) {
      this.suppressionFileErrors = [
        {
          line: 0,
          entry: "",
          message: `could not read suppressions file: ${
            error instanceof Error ? error.message : String(error)
          }`,
        },
      ];
    }
  }

  /** Render the MEMORY.md digest for the current store state. */
  renderDigest(): string {
    const global = this.globalStore();
    return renderMemoryDigest({
      outcomes: this.outcomes,
      suppressions: this.activeSuppressions(),
      allSuppressions: [...this.suppressions, ...this.fileSuppressions],
      corruptLines: this.corruptLines,
      ingestedReceipts: this.ingested.size,
      config: this.config,
      generatedAt: this.now().toISOString(),
      suppressionsFileErrors: this.suppressionFileErrors,
      // Cross-project section only when this project opted in.
      crossProject: global
        ? {
            globalPath: global.dir,
            projectKey: this.projectKey(),
            globalRecords: global.records.length,
            globalProjects: new Set(global.records.map((r) => r.projectKey)).size,
            globalCorruptLines: global.corruptLines,
            contributionWarning: this.contributionWarning,
            rules: globalRuleStats(
              global.records.filter((r) => r.projectKey !== this.projectKey()),
            ),
            suggestions: this.suggestions(
              // Digest has no live findings; suggest from rules this
              // project has seen and not suppressed.
              [...new Map(this.outcomes.map((r) => [r.rule, r])).values()].map(
                (record): Finding => ({
                  id: record.findingId,
                  rule: record.rule,
                  category: record.category,
                  severity: record.severity,
                  file: record.file,
                  line: record.line,
                  message: "",
                  evidence: "",
                  confidence: "high",
                  source: "memory",
                }),
              ),
            ),
          }
        : undefined,
    });
  }

  /**
   * Rewrite MEMORY.md from the store. A digest failure warns and
   * continues; it must never fail a check or swarm run.
   */
  refreshDigest(force = false): boolean {
    if (this.readOnly || !this.config.enabled) return false;
    // Without force, an untouched project stays untouched: no digest
    // is created until there is something to digest. The digest CLI
    // forces, so an empty store still gets an honest empty digest.
    if (
      !force &&
      this.outcomes.length === 0 &&
      this.suppressions.length === 0 &&
      this.fileSuppressions.length === 0 &&
      this.suppressionFileErrors.length === 0 &&
      !existsSync(this.outcomesPath)
    ) {
      return false;
    }
    try {
      mkdirSync(this.dir, { recursive: true });
      const tmp = `${this.digestPath}.tmp-${process.pid}`;
      writeFileSync(tmp, this.renderDigest());
      renameSync(tmp, this.digestPath);
      this.digestWarning = null;
      return true;
    } catch (error) {
      this.digestWarning =
        `could not write memory digest at ${this.digestPath}: ` +
        (error instanceof Error ? error.message : String(error));
      console.error(`Warning: ${this.digestWarning}`);
      return false;
    }
  }

  private appendLine(line: StoreLine): void {
    if (this.readOnly || !this.config.enabled) return;
    mkdirSync(this.dir, { recursive: true });
    appendFileSync(this.outcomesPath, `${JSON.stringify(line)}\n`);
  }

  private writeIndex(): void {
    if (this.readOnly || !this.config.enabled) return;
    try {
      mkdirSync(this.dir, { recursive: true });
      const tmp = `${this.indexPath}.tmp-${process.pid}`;
      writeFileSync(tmp, `${JSON.stringify(this.index(), null, 2)}\n`);
      renameSync(tmp, this.indexPath);
    } catch {
      // The index is derived; the log is the source of truth.
    }
  }

  index(): MemoryIndex {
    const byKind: Record<string, number> = {};
    for (const record of this.outcomes) {
      byKind[record.kind] = (byKind[record.kind] ?? 0) + 1;
    }
    return {
      version: 1,
      updatedAt: this.now().toISOString(),
      outcomes: this.outcomes.length,
      suppressions: this.suppressions.length,
      activeSuppressions: this.activeSuppressions().length,
      ingestedReceipts: this.ingested.size,
      corruptLines: this.corruptLines,
      byKind,
    };
  }

  /** Append one outcome. Returns false when it already exists. */
  appendOutcome(record: OutcomeRecord): boolean {
    if (!this.config.enabled) return false;
    if (this.outcomes.some((existing) => existing.id === record.id)) return false;
    const clean: OutcomeRecord = {
      ...record,
      reason: record.reason ? redactSecretsInText(record.reason).slice(0, 300) : undefined,
      evidence: record.evidence
        ? redactSecretsInText(record.evidence).slice(0, 160)
        : undefined,
    };
    this.outcomes.push(clean);
    this.appendLine({ type: "outcome", record: clean });
    this.maybeCompact();
    this.writeIndex();
    // Opt-in only; failure warns and never fails the run.
    if (this.crossProjectEnabled) this.contributeOutcome(clean);
    this.refreshDigest();
    return true;
  }

  private outcomeFor(
    finding: Finding,
    kind: OutcomeKind,
    source: OutcomeSource,
    extra: Partial<OutcomeRecord> = {},
  ): OutcomeRecord {
    return {
      v: 1,
      id: extra.id ?? hashId([kind, source, extra.receiptId ?? "", finding.id, this.now().toISOString(), randomUUID()]),
      ts: extra.ts ?? this.now().toISOString(),
      kind,
      source,
      receiptId: extra.receiptId,
      findingId: finding.id,
      rule: finding.rule,
      category: finding.category,
      severity: finding.severity,
      file: finding.file,
      line: finding.line,
      reason: extra.reason,
      reasonClass: extra.reasonClass,
      evidence: finding.evidence,
      patchSource: extra.patchSource,
      modelTier: extra.modelTier,
      blastFiles: extra.blastFiles,
      blastLines: extra.blastLines,
    };
  }

  /**
   * Record a check run: first sightings as seen, returns after a
   * verified resolution as reappeared, and previously known findings
   * absent from a full measured scan as verified-resolved.
   */
  recordCheck(
    findings: Finding[],
    measuredCategories: Category[] | null,
  ): { seen: number; reappeared: number; resolved: number } {
    const result = { seen: 0, reappeared: 0, resolved: 0 };
    if (!this.config.enabled || this.readOnly) return result;
    const presentIds = new Set(findings.map((f) => f.id));
    for (const finding of findings) {
      const history = this.outcomes.filter((r) => r.findingId === finding.id);
      const lastResolved = [...history].reverse()
        .find((r) => r.kind === "verified-resolved");
      const seenAfterResolve = lastResolved
        ? history.some(
            (r) => (r.kind === "seen" || r.kind === "reappeared") && r.ts > lastResolved.ts,
          )
        : false;
      if (lastResolved && !seenAfterResolve) {
        if (this.appendOutcome(this.outcomeFor(finding, "reappeared", "check", {
          reason: "Finding present again after a verified resolution",
        }))) result.reappeared += 1;
      } else if (history.length === 0) {
        if (this.appendOutcome(this.outcomeFor(finding, "seen", "check"))) {
          result.seen += 1;
        }
      }
    }
    if (measuredCategories !== null) {
      const measured = new Set(measuredCategories);
      const known = new Map<string, OutcomeRecord>();
      for (const record of this.outcomes) {
        if (record.kind === "seen" || record.kind === "applied" || record.kind === "proposed") {
          known.set(record.findingId, record);
        }
      }
      for (const [findingId, record] of known) {
        if (presentIds.has(findingId) || !measured.has(record.category)) continue;
        const alreadyResolved = this.outcomes.some(
          (r) => r.findingId === findingId && r.kind === "verified-resolved" && r.ts >= record.ts,
        );
        if (alreadyResolved) continue;
        const finding: Finding = {
          id: record.findingId,
          rule: record.rule,
          category: record.category,
          severity: record.severity,
          file: record.file,
          line: record.line,
          message: "",
          evidence: record.evidence ?? "",
          confidence: "high",
          source: "memory",
        };
        if (this.appendOutcome(this.outcomeFor(finding, "verified-resolved", "check", {
          reason: "Finding absent from a full measured scan",
        }))) result.resolved += 1;
      }
    }
    return result;
  }

  /** Record outcomes from one patch receipt. Idempotent by receipt id. */
  recordPatchReceipt(
    receipt: PatchReceipt,
    source: OutcomeSource = "patch",
    extra: { modelTier?: "small" | "large" } = {},
  ): number {
    if (!this.config.enabled || this.readOnly) return 0;
    if (this.ingested.has(receipt.id)) return 0;
    let added = 0;
    const verified = receipt.attempts.find((a) => a.outcome === "verified");
    const provenance = {
      // Attempt source is "codemod:<rules>" or a provider label
      // that may carry a model name; only the class is recorded.
      patchSource: (verified
        ? verified.source.startsWith("codemod")
          ? "codemod"
          : verified.source === "unknown"
            ? "other"
            : "llm"
        : undefined) as OutcomeRecord["patchSource"],
      modelTier: extra.modelTier,
      blastFiles: receipt.filesTouched.length,
      blastLines: receipt.attempts.reduce(
        (max, attempt) => Math.max(max, attempt.changedLines), 0,
      ),
    };
    const resolvedKeys = new Set(verified?.resolvedKeys ?? []);
    const groups = new Set(receipt.findingsTargeted.map((f) => `${f.rule}|${f.file}`));
    const allResolved =
      verified !== undefined && verified.targetedResolved >= groups.size && groups.size > 0;
    for (const finding of receipt.findingsTargeted) {
      const base = {
        receiptId: receipt.id,
        ts: receipt.finishedAt || receipt.createdAt,
        ...provenance,
      };
      if (receipt.decision === "proposed" || receipt.decision === "applied") {
        if (this.appendOutcome(this.outcomeFor(finding, receipt.decision, source, {
          ...base,
          id: hashId([receipt.id, receipt.decision, finding.id]),
          reason: receipt.decisionReasons.join(" "),
        }))) added += 1;
        const groupResolved = allResolved || resolvedKeys.has(`${finding.rule}|${finding.file}`);
        if (receipt.decision === "applied" && groupResolved) {
          if (this.appendOutcome(this.outcomeFor(finding, "verified-resolved", source, {
            ...base,
            id: hashId([receipt.id, "verified-resolved", finding.id]),
            reason: "Patch applied and verification held in isolation",
          }))) added += 1;
        }
      } else {
        const reasons = [
          ...receipt.decisionReasons,
          ...receipt.attempts.flatMap((a) => a.reasons),
        ];
        if (this.appendOutcome(this.outcomeFor(finding, "rejected", source, {
          ...base,
          id: hashId([receipt.id, "rejected", finding.id]),
          reason: reasons.join(" ").slice(0, 300),
          reasonClass: classifyRejection(reasons),
        }))) added += 1;
      }
    }
    this.ingested.add(receipt.id);
    this.appendLine({ type: "ingested", receiptId: receipt.id, ts: this.now().toISOString() });
    this.writeIndex();
    return added;
  }

  /**
   * Record a swarm receipt. Agents that ran the patch loop are
   * recorded from their patch receipts; the swarm receipt itself
   * contributes skipped and conflict outcomes.
   */
  recordSwarmReceipt(receipt: SwarmReceiptLike): number {
    if (!this.config.enabled || this.readOnly) return 0;
    let added = 0;
    for (const agent of receipt.agents ?? []) {
      if (agent.patchReceiptPath && existsSync(agent.patchReceiptPath)) {
        try {
          const patch = JSON.parse(readFileSync(agent.patchReceiptPath, "utf-8")) as PatchReceipt;
          added += this.recordPatchReceipt(patch, "swarm", {
            modelTier:
              agent.tier === "small" || agent.tier === "large" ? agent.tier : undefined,
          });
        } catch {
          // A corrupt receipt file never crashes memory recording.
        }
      }
      // Policy skips are not rejections; conflicts and LLM
      // unavailability are recorded with their reason class.
      if (agent.outcome !== "conflict" && agent.skipKind !== "llm") continue;
      for (const entry of agent.findings ?? []) {
        const finding: Finding = {
          id: entry.id,
          rule: entry.rule,
          category: agent.role as Category,
          severity: entry.severity,
          file: entry.file,
          line: entry.line,
          message: "",
          evidence: "",
          confidence: "high",
          source: "swarm",
        };
        const kind: OutcomeKind = "rejected";
        if (this.appendOutcome(this.outcomeFor(finding, kind, "swarm", {
          receiptId: receipt.id,
          id: hashId([receipt.id, agent.outcome, entry.id]),
          reason: (agent.reasons ?? []).join(" ").slice(0, 300),
          reasonClass:
            agent.outcome === "conflict"
              ? "conflict"
              : agent.skipKind === "llm"
                ? "llm-unavailable"
                : "other",
        }))) added += 1;
      }
    }
    if (!this.ingested.has(receipt.id)) {
      this.ingested.add(receipt.id);
      this.appendLine({ type: "ingested", receiptId: receipt.id, ts: this.now().toISOString() });
      this.writeIndex();
    }
    return added;
  }

  /** Ingest existing patch and swarm receipts from the artifact dir. */
  ingestReceipts(): { ingested: number; outcomes: number; corrupt: number } {
    const result = { ingested: 0, outcomes: 0, corrupt: 0 };
    if (!this.config.enabled || this.readOnly || !existsSync(this.artifactDir)) return result;
    let names: string[] = [];
    try {
      names = readdirSync(this.artifactDir).sort();
    } catch {
      return result;
    }
    for (const name of names) {
      const isPatch = /^receipt-.+\.json$/.test(name);
      const isSwarm = /^swarm-.+\.json$/.test(name);
      if (!isPatch && !isSwarm) continue;
      try {
        const parsed = JSON.parse(readFileSync(join(this.artifactDir, name), "utf-8"));
        if (!parsed?.id || this.ingested.has(parsed.id)) continue;
        const before = this.outcomes.length;
        if (isPatch) this.recordPatchReceipt(parsed as PatchReceipt, "receipt-ingest");
        else this.recordSwarmReceipt(parsed as SwarmReceiptLike);
        result.ingested += 1;
        result.outcomes += this.outcomes.length - before;
      } catch {
        result.corrupt += 1;
      }
    }
    if (result.ingested > 0) this.refreshDigest();
    return result;
  }

  private isActive(suppression: Suppression, now: Date): boolean {
    return (
      suppression.active &&
      (suppression.expiresAt === null || suppression.expiresAt > now.toISOString())
    );
  }

  /** Active store suppressions only (explicit and auto). */
  activeStoreSuppressions(now: Date = this.now()): Suppression[] {
    return this.suppressions.filter((s) => this.isActive(s, now));
  }

  /** Active suppressions from every source: file, explicit, auto. */
  activeSuppressions(now: Date = this.now()): Suppression[] {
    return [
      ...this.fileSuppressions.filter((s) => this.isActive(s, now)),
      ...this.activeStoreSuppressions(now),
    ];
  }

  private saveSuppression(suppression: Suppression): void {
    const index = this.suppressions.findIndex((s) => s.id === suppression.id);
    if (index >= 0) this.suppressions[index] = suppression;
    else this.suppressions.push(suppression);
    this.appendLine({ type: "suppression", suppression });
    this.writeIndex();
    // Explicit human suppressions contribute an aggregate signal
    // when opted in; auto-suppressions and reasons never cross.
    if (this.crossProjectEnabled && suppression.active) {
      this.contributeSuppressions([suppression]);
    }
    this.refreshDigest();
  }

  suppress(input: {
    targetType: "finding" | "rule";
    target: string;
    file?: string;
    category?: Category;
    severity?: Severity;
    reason: string;
    expiresDays?: number;
  }): Suppression {
    const now = this.now();
    const suppression: Suppression = {
      id: hashId(["explicit", input.targetType, input.target, input.file ?? "", now.toISOString()]),
      targetType: input.targetType,
      target: input.target,
      file: input.file,
      category: input.category,
      severity: input.severity,
      reason: redactSecretsInText(input.reason).slice(0, 300),
      source: "explicit",
      createdAt: now.toISOString(),
      expiresAt:
        input.expiresDays !== undefined
          ? new Date(now.getTime() + input.expiresDays * 86_400_000).toISOString()
          : null,
      active: true,
    };
    this.saveSuppression(suppression);
    return suppression;
  }

  /**
   * Remove store suppressions matching a target. File suppressions
   * are removed by editing suppressions.md, never from here.
   */
  unsuppress(target: string): number {
    let changed = 0;
    for (const suppression of this.activeStoreSuppressions()) {
      if (suppression.target !== target && suppression.id !== target) continue;
      this.saveSuppression({ ...suppression, active: false });
      changed += 1;
    }
    return changed;
  }

  /** Record an explicit user decline, which can feed auto-suppression. */
  decline(finding: Finding, reason: string): boolean {
    return this.appendOutcome(this.outcomeFor(finding, "rejected", "memory-cli", {
      reason,
      reasonClass: "user-declined",
    }));
  }

  private matchingSuppression(finding: Finding): Suppression | null {
    for (const suppression of this.activeSuppressions()) {
      if (suppression.targetType === "finding" && suppression.target === finding.id) {
        return suppression;
      }
      if (
        suppression.targetType === "rule" &&
        suppression.target === finding.rule &&
        (suppression.file === undefined || suppression.file === finding.file)
      ) {
        // Auto-suppression never hides a critical security finding,
        // even when a rule suppression was created from lesser ones.
        if (
          suppression.source === "auto" &&
          finding.category === "security" &&
          finding.severity === "critical"
        ) {
          continue;
        }
        return suppression;
      }
    }
    return null;
  }

  /**
   * Split findings into active and suppressed. Repeated reviewer
   * vetoes or user declines of the same rule in the same file create
   * an expiring auto-suppression at the configured threshold.
   * Critical security findings are never auto-suppressed.
   */
  partition(findings: Finding[]): PartitionResult {
    const autoCreated: Suppression[] = [];
    if (!this.config.enabled) {
      return { active: findings, suppressed: [], autoCreated, suppressionFileErrors: [] };
    }
    if (!this.readOnly) {
      const groups = new Map<string, Finding>();
      for (const finding of findings) {
        groups.set(`${finding.rule}|${finding.file}`, finding);
      }
      for (const finding of groups.values()) {
        if (finding.category === "security" && finding.severity === "critical") continue;
        if (this.matchingSuppression(finding)) continue;
        const priorAuto = this.suppressions
          .filter(
            (s) =>
              s.source === "auto" &&
              s.targetType === "rule" &&
              s.target === finding.rule &&
              s.file === finding.file,
          )
          .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))[0];
        const after = priorAuto?.expiresAt ?? null;
        const count = vetoDeclineCount(this.outcomes, finding.rule, finding.file, after);
        if (count < this.config.autoSuppressThreshold) continue;
        const now = this.now();
        const suppression: Suppression = {
          id: hashId(["auto", finding.rule, finding.file, now.toISOString()]),
          targetType: "rule",
          target: finding.rule,
          file: finding.file,
          category: finding.category,
          severity: finding.severity,
          reason:
            `Auto-suppressed after ${count} reviewer-veto or user-declined ` +
            `rejections (threshold ${this.config.autoSuppressThreshold}). ` +
            "Review by the expiry date or unsuppress explicitly.",
          source: "auto",
          createdAt: now.toISOString(),
          expiresAt: new Date(
            now.getTime() + this.config.suppressionReviewDays * 86_400_000,
          ).toISOString(),
          active: true,
        };
        this.saveSuppression(suppression);
        autoCreated.push(suppression);
        for (const target of findings.filter(
          (f) => f.rule === finding.rule && f.file === finding.file,
        )) {
          this.appendOutcome(this.outcomeFor(target, "suppressed", "memory-cli", {
            reason: suppression.reason,
          }));
        }
      }
    }
    const active: Finding[] = [];
    const suppressed: SuppressedFinding[] = [];
    for (const finding of findings) {
      const suppression = this.matchingSuppression(finding);
      if (suppression) suppressed.push({ finding, suppression });
      else active.push(finding);
    }
    return {
      active,
      suppressed,
      autoCreated,
      suppressionFileErrors: this.suppressionFileErrors,
    };
  }

  /**
   * Local adjustment plus bounded cross-project transfer, clamped
   * to the same rankingInfluence bound. With cross-project off
   * this is exactly the Phase 4 local adjustment.
   */
  rankingAdjustment(finding: Finding): number {
    const local = rankingAdjustment(this.outcomes, finding, this.config);
    const global = this.globalStore();
    if (!global) return local;
    const localSignal = this.outcomes.filter(
      (record) =>
        record.rule === finding.rule &&
        (record.kind === "verified-resolved" ||
          record.kind === "reappeared" ||
          record.kind === "applied" ||
          record.kind === "rejected"),
    ).length;
    const transferred = globalRankingAdjustment(
      global.records,
      finding,
      this.config,
      this.projectKey(),
      localSignal,
      this.now(),
    );
    const bound = this.config.rankingInfluence;
    return Math.max(-bound, Math.min(bound, local + transferred));
  }

  adjustmentFn(): (finding: Finding) => number {
    return (finding) => this.rankingAdjustment(finding);
  }

  digest(category: Category, findings: Finding[], budgetChars = 1200): string {
    if (!this.config.enabled) return "";
    const local = historyDigest(this.outcomes, category, findings, budgetChars);
    const global = this.globalStore();
    if (!global) return local;
    const line = globalHistoryLine(global.records, category, findings, this.projectKey());
    if (!line) return local;
    const combined = local ? `${local}\n${line}` : line;
    return combined.length <= budgetChars
      ? combined
      : `${combined.slice(0, budgetChars - 3)}...`;
  }

  /**
   * Advisory suppression suggestions from other projects for these
   * findings. Excludes rules already suppressed locally and rules
   * whose suggestion was dismissed and has not expired. Never
   * affects the gate, score, or routing.
   */
  suggestions(findings: Finding[]): SuppressionSuggestion[] {
    const global = this.globalStore();
    if (!global) return [];
    const now = this.now().toISOString();
    const dismissed = new Set(
      this.dismissals.filter((d) => d.expiresAt > now).map((d) => d.rule),
    );
    const suppressedRules = new Set(
      this.activeSuppressions()
        .filter((s) => s.targetType === "rule")
        .map((s) => s.target),
    );
    return suppressionSuggestions(
      global.records,
      findings,
      this.config,
      this.projectKey(),
    ).filter((s) => !dismissed.has(s.rule) && !suppressedRules.has(s.rule));
  }

  /** Dismiss a suggestion locally for the configured period. */
  dismissSuggestion(rule: string): SuggestionDismissal {
    const now = this.now();
    const dismissal: SuggestionDismissal = {
      rule,
      dismissedAt: now.toISOString(),
      expiresAt: new Date(
        now.getTime() + this.config.suggestionDismissDays * 86_400_000,
      ).toISOString(),
    };
    this.dismissals.push(dismissal);
    this.appendLine({ type: "suggestion-dismissal", dismissal });
    this.writeIndex();
    this.refreshDigest();
    return dismissal;
  }

  status(): {
    enabled: boolean;
    dir: string;
    digestPath: string;
    suppressionsPath: string;
    suppressionFileErrors: SuppressionFileError[];
    index: MemoryIndex;
    suppressions: Suppression[];
    crossProject: ReturnType<MemoryStore["crossProjectStatus"]>;
  } {
    return {
      enabled: this.config.enabled,
      dir: this.dir,
      digestPath: this.digestPath,
      suppressionsPath: this.suppressionsPath,
      suppressionFileErrors: this.suppressionFileErrors,
      index: this.index(),
      suppressions: this.activeSuppressions(),
      crossProject: this.crossProjectStatus(),
    };
  }

  exportData(): {
    version: 1;
    exportedAt: string;
    project: string;
    outcomes: OutcomeRecord[];
    suppressions: Suppression[];
    ingestedReceipts: string[];
    dismissals: SuggestionDismissal[];
    corruptLines: number;
  } {
    return {
      version: 1,
      exportedAt: this.now().toISOString(),
      project: this.project,
      outcomes: this.outcomes,
      suppressions: this.suppressions,
      ingestedReceipts: [...this.ingested].sort(),
      dismissals: this.dismissals,
      corruptLines: this.corruptLines,
    };
  }

  /** Import an export. Idempotent by outcome and suppression id. */
  importData(data: {
    outcomes?: OutcomeRecord[];
    suppressions?: Suppression[];
    ingestedReceipts?: string[];
    dismissals?: SuggestionDismissal[];
  }): { outcomes: number; suppressions: number } {
    let outcomes = 0;
    let suppressions = 0;
    for (const record of data.outcomes ?? []) {
      if (record?.id && this.appendOutcome(record)) outcomes += 1;
    }
    for (const suppression of data.suppressions ?? []) {
      if (!suppression?.id) continue;
      if (this.suppressions.some((s) => s.id === suppression.id)) continue;
      this.saveSuppression(normalizeSuppression(suppression));
      suppressions += 1;
    }
    for (const receiptId of data.ingestedReceipts ?? []) {
      if (!this.ingested.has(receiptId)) {
        this.ingested.add(receiptId);
        this.appendLine({ type: "ingested", receiptId, ts: this.now().toISOString() });
      }
    }
    for (const dismissal of data.dismissals ?? []) {
      if (!dismissal?.rule) continue;
      if (this.dismissals.some(
        (d) => d.rule === dismissal.rule && d.dismissedAt === dismissal.dismissedAt,
      )) continue;
      this.dismissals.push(dismissal);
      this.appendLine({ type: "suggestion-dismissal", dismissal });
    }
    this.writeIndex();
    return { outcomes, suppressions };
  }

  private maybeCompact(): void {
    if (this.outcomes.length > this.config.retentionMaxRecords) this.compact();
  }

  /**
   * Rewrite the log keeping every suppression and ingested marker
   * plus the most recent outcomes up to the retention cap.
   */
  compact(): { kept: number; dropped: number } {
    const cap = this.config.retentionMaxRecords;
    const kept = this.outcomes.slice(-cap);
    const dropped = this.outcomes.length - kept.length;
    if (this.readOnly || !this.config.enabled) return { kept: kept.length, dropped: 0 };
    const lines: StoreLine[] = [
      ...kept.map((record): StoreLine => ({ type: "outcome", record })),
      ...this.suppressions.map((suppression): StoreLine => ({ type: "suppression", suppression })),
      ...[...this.ingested].sort().map(
        (receiptId): StoreLine => ({ type: "ingested", receiptId, ts: this.now().toISOString() }),
      ),
      ...this.dismissals.map(
        (dismissal): StoreLine => ({ type: "suggestion-dismissal", dismissal }),
      ),
    ];
    mkdirSync(this.dir, { recursive: true });
    const tmp = `${this.outcomesPath}.tmp-${process.pid}`;
    writeFileSync(tmp, lines.map((line) => JSON.stringify(line)).join("\n") + "\n");
    renameSync(tmp, this.outcomesPath);
    this.outcomes = kept;
    this.corruptLines = 0;
    this.writeIndex();
    return { kept: kept.length, dropped };
  }

  /** Delete the store directory. Refuses obviously wrong targets. */
  forget(): void {
    const dir = resolve(this.dir);
    if (dir === resolve(this.project) || dir === "/" || dir.length < 8) {
      throw new Error(`Refusing to delete suspicious memory path: ${dir}`);
    }
    // The generated digest lives in the store dir and is deleted
    // with it. suppressions.md is a human-owned project file and
    // is never deleted by forget.
    rmSync(dir, { recursive: true, force: true });
    this.outcomes = [];
    this.suppressions = [];
    this.dismissals = [];
    this.ingested = new Set();
    this.corruptLines = 0;
  }
}

export function openMemory(project: string, options: OpenMemoryOptions = {}): MemoryStore {
  return MemoryStore.open(project, options);
}
