import { describe, it, expect } from "bun:test";
import { generatePlan } from "./plan.ts";

// Rewritten in Phase 0: the old tests asserted fictional phase counts
// (auth was claimed to have 3 phases; the real plan has 4). These assert
// the behavior generatePlan actually has.
describe("generatePlan", () => {
  it("auth idea gets the 4-phase auth plan", () => {
    const plan = generatePlan("add user authentication");
    expect(plan.phases.length).toBe(4);
    expect(plan.phases[0].name).toBe("Research & Design");
    expect(plan.phases[0].tasks.length).toBe(4);
    expect(plan.phases[1].name).toBe("Implementation");
    expect(plan.phases[2].name).toBe("Security & Testing");
    expect(plan.phases[3].name).toBe("Deployment");
    expect(plan.estimatedTime).toBe("2-3 weeks");
    expect(plan.complexity).toBe("Medium");
  });

  it("auth plan carries OAuth/password risks", () => {
    const plan = generatePlan("add login");
    const risks = plan.phases[0].risks ?? [];
    expect(risks.some((r) => r.includes("OAuth") || r.includes("Password"))).toBe(true);
  });

  it("payment idea gets the 3-phase payment plan", () => {
    const plan = generatePlan("implement payment processing");
    expect(plan.phases.length).toBe(3);
    expect(plan.phases[0].name).toBe("Requirements & Setup");
    expect(plan.phases[1].name).toBe("Integration");
    expect(plan.phases[2].name).toBe("Testing & Launch");
    expect(plan.complexity).toBe("Medium-High");
  });

  it("unknown idea gets the generic 3-phase plan", () => {
    const plan = generatePlan("add a settings page");
    expect(plan.phases.length).toBe(3);
    expect(plan.phases[0].name).toBe("Planning");
    expect(plan.estimatedTime).toBe("1-2 weeks");
  });

  it("every phase has tasks", () => {
    for (const idea of ["auth", "stripe billing", "anything else"]) {
      for (const phase of generatePlan(idea).phases) {
        expect(phase.tasks.length).toBeGreaterThan(0);
      }
    }
  });
});
