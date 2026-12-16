/**
 * Findings bus: dedupe overlapping findings, rank by severity,
 * confidence, and blast radius, route to specialists. Pure and
 * deterministic: same findings and config, same plan.
 */
import {
  CATEGORIES,
  SEVERITY_WEIGHTS,
  dedupeFindings,
  sortFindings,
  type Category,
  type Finding,
  type Severity,
} from "../findings.ts";
import { isCodemodEligible } from "../patch.ts";
import { SPECIALIST_ROLES, type SpecialistRole, type SwarmConfig } from "./roles.ts";

export const MAX_FILES_PER_AGENT = 5;

export interface RankedFinding {
  finding: Finding;
  rankScore: number;
  /** Bounded outcome-history adjustment (Phase 4), 0 without memory. */
  memoryAdjustment: number;
  /** Findings sharing this file, capped; a blast-radius estimate. */
  blastRadius: number;
}

export interface AgentAssignment {
  role: SpecialistRole;
  findings: Finding[];
  targetFiles: string[];
  rankScore: number;
  codemodOnly: boolean;
}

export interface SwarmPlan {
  assignments: AgentAssignment[];
  dropped: Array<{ findingId: string; rule: string; file: string; reason: string }>;
  duplicates: Array<{ keptId: string; droppedId: string; reason: string }>;
  /** Assignment pairs sharing a target file; they must serialize. */
  conflicts: Array<{ roles: [Category, Category]; files: string[] }>;
}

const SEVERITY_RANK: Record<Severity, number> = {
  critical: 0, high: 1, medium: 2, low: 3, info: 4,
};
const CONFIDENCE_FACTOR: Record<Finding["confidence"], number> = {
  high: 1, medium: 0.7, low: 0.4,
};
export function rankFindings(
  findings: Finding[],
  adjustmentFor?: (finding: Finding) => number,
): RankedFinding[] {
  const perFile = new Map<string, number>();
  for (const finding of findings) {
    perFile.set(finding.file, (perFile.get(finding.file) ?? 0) + 1);
  }
  return findings
    .map((finding) => {
      const blastRadius = Math.min(perFile.get(finding.file) ?? 1, 5);
      const memoryAdjustment = adjustmentFor ? adjustmentFor(finding) : 0;
      const rankScore =
        SEVERITY_WEIGHTS[finding.severity] * CONFIDENCE_FACTOR[finding.confidence] +
        blastRadius +
        memoryAdjustment;
      return { finding, rankScore, memoryAdjustment, blastRadius };
    })
    .sort((a, b) => {
      if (b.rankScore !== a.rankScore) return b.rankScore - a.rankScore;
      const ordered = sortFindings([a.finding, b.finding]);
      return ordered[0].id === a.finding.id ? -1 : 1;
    });
}

function ruleFamily(rule: string): string {
  return rule.split("-")[0];
}

/**
 * Route findings to specialists. Pure and deterministic: exact
 * duplicates and overlapping same file/line/rule-family findings are
 * deduped (best severity/confidence kept), severity floor and
 * enabled roles filter with recorded reasons, per-agent caps trim
 * with recorded reasons, assignments rank by their top finding.
 */
export function planSwarm(
  findings: Finding[],
  config: SwarmConfig,
  adjustmentFor?: (finding: Finding) => number,
): SwarmPlan {
  const dropped: SwarmPlan["dropped"] = [];
  const duplicates: SwarmPlan["duplicates"] = [];

  const unique = dedupeFindings(findings);
  for (const finding of findings) {
    if (!unique.some((kept) => kept.id === finding.id)) {
      duplicates.push({
        keptId: finding.id,
        droppedId: finding.id,
        reason: "exact duplicate finding id",
      });
    }
  }

  const byOverlap = new Map<string, Finding[]>();
  for (const finding of unique) {
    const key = `${finding.file}|${finding.line}|${ruleFamily(finding.rule)}`;
    const list = byOverlap.get(key) ?? [];
    list.push(finding);
    byOverlap.set(key, list);
  }
  const deduped: Finding[] = [];
  for (const key of [...byOverlap.keys()].sort()) {
    const group = byOverlap.get(key) ?? [];
    const ranked = [...group].sort((a, b) => {
      const bySeverity = SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity];
      if (bySeverity !== 0) return bySeverity;
      const byConfidence = CONFIDENCE_FACTOR[b.confidence] - CONFIDENCE_FACTOR[a.confidence];
      if (byConfidence !== 0) return byConfidence;
      return a.rule < b.rule ? -1 : 1;
    });
    deduped.push(ranked[0]);
    for (const extra of ranked.slice(1)) {
      duplicates.push({
        keptId: ranked[0].id,
        droppedId: extra.id,
        reason: `overlaps ${ranked[0].rule} at ${extra.file}:${extra.line} (same rule family)`,
      });
    }
  }

  const floorRank = SEVERITY_RANK[config.severityFloor];
  const routable: Finding[] = [];
  for (const finding of sortFindings(deduped)) {
    if (SEVERITY_RANK[finding.severity] > floorRank) {
      dropped.push({
        findingId: finding.id, rule: finding.rule, file: finding.file,
        reason: `below severity floor ${config.severityFloor}`,
      });
    } else if (!config.enabledRoles.includes(finding.category)) {
      dropped.push({
        findingId: finding.id, rule: finding.rule, file: finding.file,
        reason: `role ${finding.category} is not enabled`,
      });
    } else {
      routable.push(finding);
    }
  }

  const ranked = rankFindings(routable, adjustmentFor);
  const assignments: AgentAssignment[] = [];
  for (const category of CATEGORIES) {
    if (!config.enabledRoles.includes(category)) continue;
    const specialist = SPECIALIST_ROLES[category];
    const mine = ranked.filter((entry) => entry.finding.category === category);
    if (mine.length === 0) continue;
    const selected: RankedFinding[] = [];
    const files = new Set<string>();
    for (const entry of mine) {
      if (selected.length >= specialist.maxFindings) {
        dropped.push({
          findingId: entry.finding.id, rule: entry.finding.rule, file: entry.finding.file,
          reason: `per-agent finding cap (${specialist.maxFindings}) for ${category}`,
        });
        continue;
      }
      if (!files.has(entry.finding.file) && files.size >= MAX_FILES_PER_AGENT) {
        dropped.push({
          findingId: entry.finding.id, rule: entry.finding.rule, file: entry.finding.file,
          reason: `per-agent file cap (${MAX_FILES_PER_AGENT}) for ${category}`,
        });
        continue;
      }
      files.add(entry.finding.file);
      selected.push(entry);
    }
    if (selected.length === 0) continue;
    assignments.push({
      role: specialist,
      findings: sortFindings(selected.map((entry) => entry.finding)),
      targetFiles: [...files].sort(),
      rankScore: selected[0].rankScore + selected.length / 100,
      codemodOnly: selected.every((entry) => isCodemodEligible(entry.finding)),
    });
  }
  assignments.sort((a, b) => {
    if (b.rankScore !== a.rankScore) return b.rankScore - a.rankScore;
    return a.role.id < b.role.id ? -1 : 1;
  });

  const conflicts: SwarmPlan["conflicts"] = [];
  for (let i = 0; i < assignments.length; i += 1) {
    for (let j = i + 1; j < assignments.length; j += 1) {
      const shared = assignments[i].targetFiles.filter((file) =>
        assignments[j].targetFiles.includes(file),
      );
      if (shared.length > 0) {
        conflicts.push({
          roles: [assignments[i].role.id, assignments[j].role.id],
          files: shared,
        });
      }
    }
  }
  return { assignments, dropped, duplicates, conflicts };
}
