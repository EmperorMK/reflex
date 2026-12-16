import { describe, it, expect } from "bun:test";
import { parseContextArgs, buildGraph, searchMemory, CONTEXT_HELP } from "./context.ts";
import type { MemoryStore } from "../../reflex-core/scripts/context.ts";

// Rewritten in Phase 0: the old tests used undefined vi mocks and
// asserted argv contents. These test the real parser and the real
// memory-backed graph/search over fixture data.
const memory: MemoryStore = {
  incidents: [
    {
      id: "inc-1",
      timestamp: "2026-01-01T00:00:00Z",
      title: "Checkout timeout",
      rootCause: "Optimistic lock retries",
      fix: "Added backoff",
      files: ["src/checkout/service.ts"],
      patterns: [],
      severity: "high",
      resolvedBy: "Emperor M.K",
    },
  ],
  patterns: [],
  decisions: [
    {
      id: "dec-1",
      timestamp: "2026-01-01T00:00:00Z",
      context: "Checkout",
      decision: "Use optimistic locking",
      rationale: "Prevent overselling",
      alternatives: [],
    },
  ],
  cycles: [],
};

describe("parseContextArgs", () => {
  it("parses --help", () => {
    expect(parseContextArgs(["--help"]).help).toBe(true);
    expect(CONTEXT_HELP).toContain("reflex context");
  });

  it("parses --trace, --who-owns, --related", () => {
    expect(parseContextArgs(["--trace", "auth timeout"]).trace).toBe("auth timeout");
    expect(parseContextArgs(["--who-owns", "payment-service"]).whoOwns).toBe("payment-service");
    expect(parseContextArgs(["--related", "src/checkout/service.ts"]).related).toBe(
      "src/checkout/service.ts",
    );
  });

  it("parses --graph --format mermaid and a positional query", () => {
    const args = parseContextArgs(["--graph", "--format", "mermaid"]);
    expect(args.graph).toBe(true);
    expect(args.format).toBe("mermaid");
    expect(parseContextArgs(["why does checkout fail?"]).query).toBe("why does checkout fail?");
  });
});

describe("buildGraph", () => {
  it("builds nodes and edges from real memory entries", () => {
    const graph = buildGraph(memory);
    expect(graph.nodes.some((n) => n.id === "inc-1" && n.type === "incident")).toBe(true);
    expect(graph.nodes.some((n) => n.id === "dec-1" && n.type === "decision")).toBe(true);
    expect(graph.edges).toEqual([{ from: "inc-1", to: "file:src/checkout/service.ts" }]);
  });

  it("empty memory gives an empty graph, not sample data", () => {
    const graph = buildGraph({ incidents: [], patterns: [], decisions: [], cycles: [] });
    expect(graph.nodes.length).toBe(0);
    expect(graph.edges.length).toBe(0);
  });
});

describe("searchMemory", () => {
  it("finds incidents and decisions by keyword", () => {
    const hits = searchMemory(memory, "checkout");
    expect(hits.length).toBe(2);
    expect(searchMemory(memory, "nonexistent-topic").length).toBe(0);
  });
});
