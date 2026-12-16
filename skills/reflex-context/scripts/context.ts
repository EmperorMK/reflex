#!/usr/bin/env bun
/**
 * Reflex Context - local engineering context graph CLI.
 *
 * The canonical context/memory implementation lives in reflex-core;
 * this file re-exports it and adds a CLI over the real local memory
 * store (~/.reflex/memory.json) plus the project outcome store
 * (.reflex/memory/, Phase 4). It prints only what is actually
 * recorded, never sample data; empty memory prints empty.
 */

import { parseArgs } from "node:util";
import { loadMemory, type MemoryStore } from "../../reflex-core/scripts/context.ts";
import { MemoryStore as OutcomeMemory } from "../../reflex-core/scripts/memory/store.ts";

export * from "../../reflex-core/scripts/context.ts";

export const CONTEXT_HELP = `
Reflex Context - Engineering context graph

Reads the local Reflex memory store (incidents, decisions, cycles).

Usage:
  reflex context [options]

Options:
  <query>              Search recorded incidents and decisions
  --trace <issue>      Search recorded incidents and decisions
  --who-owns <file>    Show recorded incidents touching a file
  --related <file>     Show recorded items related to a file
  --graph              Export context graph from local memory
  --project <path>     Project outcome store to include (default: cwd)
  --format <type>      Output format: text, mermaid, json (default: text)
  --help, -h           Show this help
`;

export interface ContextArgs {
  query?: string;
  trace?: string;
  whoOwns?: string;
  related?: string;
  graph: boolean;
  format: string;
  help: boolean;
  project?: string;
}

export function parseContextArgs(argv: string[]): ContextArgs {
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      trace: { type: "string" },
      "who-owns": { type: "string" },
      related: { type: "string" },
      graph: { type: "boolean", default: false },
      format: { type: "string", default: "text" },
      help: { type: "boolean", short: "h", default: false },
      project: { type: "string" },
    },
    strict: false,
    allowPositionals: true,
  });
  return {
    query: positionals[0],
    trace: values.trace as string | undefined,
    whoOwns: values["who-owns"] as string | undefined,
    related: values.related as string | undefined,
    graph: values.graph as boolean,
    format: values.format as string,
    help: values.help as boolean,
    project: values.project as string | undefined,
  };
}

export function buildGraph(memory: MemoryStore): {
  nodes: Array<{ id: string; type: string; label: string }>;
  edges: Array<{ from: string; to: string }>;
} {
  const nodes: Array<{ id: string; type: string; label: string }> = [];
  const edges: Array<{ from: string; to: string }> = [];
  for (const incident of memory.incidents) {
    nodes.push({ id: incident.id, type: "incident", label: incident.title });
    for (const file of incident.files) {
      const fileId = `file:${file}`;
      if (!nodes.some((n) => n.id === fileId)) {
        nodes.push({ id: fileId, type: "file", label: file });
      }
      edges.push({ from: incident.id, to: fileId });
    }
  }
  for (const decision of memory.decisions) {
    nodes.push({ id: decision.id, type: "decision", label: decision.decision });
  }
  return { nodes, edges };
}

export function searchMemory(memory: MemoryStore, query: string): string[] {
  const q = query.toLowerCase();
  const hits: string[] = [];
  for (const incident of memory.incidents) {
    const hay = `${incident.title} ${incident.rootCause} ${incident.fix} ${incident.files.join(" ")}`.toLowerCase();
    if (hay.includes(q)) hits.push(`Incident: ${incident.title} (fix: ${incident.fix})`);
  }
  for (const decision of memory.decisions) {
    const hay = `${decision.decision} ${decision.rationale} ${decision.context}`.toLowerCase();
    if (hay.includes(q)) hits.push(`Decision: ${decision.decision}`);
  }
  return hits;
}

export function searchOutcomes(project: string, query: string): string[] {
  try {
    const store = OutcomeMemory.open(project, { readOnly: true, ingest: false });
    const q = query.toLowerCase();
    return store.outcomes
      .filter((record) =>
        [record.rule, record.file, record.kind, record.reason ?? ""]
          .join(" ")
          .toLowerCase()
          .includes(q),
      )
      .slice(-20)
      .map(
        (record) =>
          `Outcome: ${record.kind} [${record.rule}] ${record.file}:${record.line}` +
          (record.reasonClass ? ` (${record.reasonClass})` : ""),
      );
  } catch {
    return [];
  }
}

export function runMain(argv: string[] = process.argv.slice(2)): number {
  const args = parseContextArgs(argv);
  if (args.help) {
    console.log(CONTEXT_HELP);
    return 0;
  }
  const memory = loadMemory();

  if (args.graph) {
    const graph = buildGraph(memory);
    if (args.format === "mermaid") {
      console.log("graph TD");
      for (const edge of graph.edges) {
        console.log(`    ${edge.from.replace(/[^A-Za-z0-9]/g, "_")} --> ${edge.to.replace(/[^A-Za-z0-9]/g, "_")}`);
      }
      if (graph.edges.length === 0) console.log("    empty[No recorded context yet]");
    } else {
      console.log(JSON.stringify(graph, null, 2));
    }
    return 0;
  }

  const project = args.project ?? process.cwd();
  const fileQuery = args.whoOwns ?? args.related;
  if (fileQuery) {
    const hits = memory.incidents.filter((i) => i.files.some((f) => f.includes(fileQuery)));
    const outcomes = searchOutcomes(project, fileQuery);
    if (hits.length === 0 && outcomes.length === 0) {
      console.log(`No recorded incidents touch ${fileQuery}. Ownership is not tracked locally yet.`);
    } else {
      for (const hit of hits) console.log(`Incident: ${hit.title} (resolved by ${hit.resolvedBy})`);
      for (const hit of outcomes) console.log(hit);
    }
    return 0;
  }

  const query = args.query ?? args.trace;
  if (query) {
    const hits = [...searchMemory(memory, query), ...searchOutcomes(project, query)];
    if (hits.length === 0) {
      console.log(`No recorded context matches "${query}".`);
    } else {
      for (const hit of hits) console.log(hit);
    }
    return 0;
  }

  try {
    const store = OutcomeMemory.open(project, { readOnly: true, ingest: false });
    const status = store.status();
    if (status.index.outcomes === 0 && status.suppressions.length === 0) {
      console.log("Project outcome memory is empty. Run reflex check or swarm to record outcomes.");
    } else {
      console.log(
        `Project outcome memory: ${status.index.outcomes} outcome(s), ` +
          `${status.suppressions.length} active suppression(s) at ${status.dir}.`,
      );
    }
  } catch {
    console.log("Project outcome memory is empty.");
  }
  console.log(CONTEXT_HELP);
  return 0;
}

if (import.meta.main) {
  process.exit(runMain());
}
