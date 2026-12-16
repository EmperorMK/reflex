/**
 * Sensing types shared by the detector modules (Phase 1, split in Phase 3).
 */
import type { Category, Confidence, Finding, FindingsSummary, Severity } from "../findings.ts";

export interface Unmeasured {
  category: Category;
  detector: string;
  reason: string;
}

export interface CategoryMetric {
  name: Category;
  /** Number of findings in this category. */
  value: number;
  target: number;
  weight: number;
  status: string;
  /** 100 minus capped severity deduction for this category, 0 when unmeasured. */
  score: number;
  details: string;
  measured: boolean;
}

export interface SensingSummary extends FindingsSummary {
  scannedFiles: number;
  skippedFiles: number;
  truncated: boolean;
  linesOfCode: number;
  sourceFiles: number;
  testFiles: number;
  /** Tested source files / source files, null when there are no source files. */
  testFileRatio: number | null;
  todoCount: number;
  /** Findings suppressed by outcome memory (Phase 4), when applied. */
  suppressed?: number;
}

export interface SensingResult {
  project: string;
  findings: Finding[];
  summary: SensingSummary;
  measured: Category[];
  unmeasured: Unmeasured[];
  score: number | null;
  /** Compatibility aliases for Phase 0 consumers. */
  compositeScore: number;
  metrics: CategoryMetric[];
  weakestMetric: string;
}

export interface SenseOptions {
  maxFiles?: number;
  maxFileBytes?: number;
  runTypecheck?: boolean;
  categories?: Category[];
}

export interface ScannedFile {
  rel: string;
  abs: string;
  content: string;
  lines: string[];
  isCode: boolean;
  isTest: boolean;
  isFixture: boolean;
}

export interface WalkResult {
  files: ScannedFile[];
  skippedFiles: number;
  truncated: boolean;
}

export interface RuleHit {
  rule: string;
  category: Category;
  severity: Severity;
  confidence: Confidence;
  source: string;
  message: string;
  evidence: string;
  column: number;
  fixHint?: string;
}
