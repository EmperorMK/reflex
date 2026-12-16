#!/usr/bin/env bun
/**
 * Reflex memory CLI (Phase 4): inspect and control the project
 * outcome store at .reflex/memory/outcomes.jsonl.
 *
 *   reflex memory status [--project <path>] [--json]
 *   reflex memory list [--project <path>] [--json]
 *   reflex memory suppress <finding-id|rule> --reason "..." [--file <path>] [--expires-days <n>] [--to-file] [--author <name>]
 *   reflex memory digest [--stdout]
 *   reflex memory unsuppress <finding-id|rule|suppression-id>
 *   reflex memory decline <finding-id> [--reason "..."]
 *   reflex memory ingest [--project <path>]
 *   reflex memory export [--out <file>]
 *   reflex memory forget --yes
 *
 * Events live in outcomes.jsonl; MEMORY.md beside it is a generated
 * digest (do not hand-edit). Human suppression decisions can live
 * in suppressions.md at the project root, committable and
 * reviewable in PRs, deliberately not under gitignored .reflex/.
 * Suppression requires an explicit reason. Repeated reviewer vetoes
 * or user declines of the same rule in the same file can create an
 * expiring auto-suppression at the configured threshold; critical
 * security findings are never auto-suppressed. The store is local,
 * redacted, inspectable, and deletable. Empty memory prints empty.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { senseProject } from "../../reflex-core/scripts/sensing.ts";
import { MemoryStore } from "../../reflex-core/scripts/memory/store.ts";
import { appendSuppressionToFile } from "../../reflex-core/scripts/memory/markdown.ts";
import { GlobalMemoryStore } from "../../reflex-core/scripts/memory/global.ts";
import { resolveMemoryConfig } from "../../reflex-core/scripts/memory/types.ts";
import type { Category, Severity } from "../../reflex-core/scripts/findings.ts";

export const MEMORY_USAGE = `Usage: reflex memory <command> [options]

Commands:
  status                 Store location, outcome counts, suppressions
  list                   Active suppressions and recent outcomes
  suppress <id|rule>     Suppress a finding or rule (requires --reason)
                         --to-file writes suppressions.md instead of the store
  digest [--stdout]      Regenerate the MEMORY.md digest (or print it)
  unsuppress <id|rule>   Remove a suppression
  decline <finding-id>   Record a user decline (feeds auto-suppression)
  ingest                 Backfill outcomes from existing .reflex receipts
  export [--out <file>]  Export the store as JSON
  import <file>          Import a previous export (idempotent)
  forget --yes           Delete the store
  contribute             Contribute local history aggregates to the
                         global store (cross-project opt-in required)
  suggestions            Advisory suppression suggestions from other
                         projects (never applied automatically)
  suggestions dismiss <rule>
                         Dismiss a suggestion for the configured period
  global status          Global aggregate store status
  global export [--out <file>]
                         Export global aggregates (salt never exported)
  global forget --yes    Delete the global store, salt included
  global forget-project  Remove only this project's contributions

Options:
  --project <path>       Project path (default: current directory)
  --reason "..."         Reason for suppress or decline
  --file <path>          Scope a rule suppression to one file
  --expires-days <n>     Suppression review/expiry in days
  --to-file              Append the suppression to suppressions.md
  --author <name>        Author recorded on a suppressions.md entry
  --stdout               Print the digest instead of writing MEMORY.md
  --out <file>           Export destination (default: stdout)
  --yes                  Confirm forget
  --cross-project        Opt into cross-project learning for this run
  --no-cross-project     Force cross-project learning off for this run
  --global-path <dir>    Global aggregate store directory
  --json                 Machine-readable output
  --help, -h             Show this help

Legacy flags still work: --status, --search <query>, --insights,
--export <file>, --import <file>.`;

function printStatus(store: MemoryStore, json: boolean): void {
  const status = store.status();
  if (json) {
    console.log(JSON.stringify(status, null, 2));
    return;
  }
  console.log("REFLEX MEMORY");
  console.log(`  Store: ${status.dir}`);
  console.log(`  Digest: ${status.digestPath} (generated, do not hand-edit)`);
  console.log(`  Suppressions file: ${status.suppressionsPath}`);
  console.log(`  Enabled: ${status.enabled}`);
  const cross = status.crossProject;
  console.log(
    `  Cross-project learning: ${cross.enabled ? "on (opted in)" : "off (default)"}` +
      (cross.enabled
        ? `, contributes: ${cross.contributes}, reads: ${cross.reads}, ` +
          `global store: ${cross.globalPath} (${cross.globalRecords} aggregate(s) ` +
          `from ${cross.globalProjects} project(s))`
        : "; global store is neither read nor written"),
  );
  if (cross.contributionWarning) {
    console.log(`  Warning: ${cross.contributionWarning}`);
  }
  for (const error of status.suppressionFileErrors) {
    console.log(
      `  Warning: suppressions.md line ${error.line} (${error.entry}): ${error.message}`,
    );
  }
  if (status.index.outcomes === 0 && status.suppressions.length === 0) {
    // status.suppressions merges file, explicit, and auto sources.
    console.log("  Memory is empty. Run reflex check, patch, or swarm to record outcomes.");
    return;
  }
  console.log(`  Outcomes: ${status.index.outcomes}`);
  for (const [kind, count] of Object.entries(status.index.byKind).sort()) {
    console.log(`    ${kind}: ${count}`);
  }
  console.log(`  Ingested receipts: ${status.index.ingestedReceipts}`);
  if (status.index.corruptLines > 0) {
    console.log(`  Corrupt lines skipped: ${status.index.corruptLines}`);
  }
  console.log(`  Active suppressions: ${status.suppressions.length}`);
  for (const suppression of status.suppressions) {
    console.log(
      `    [${suppression.source}] ${suppression.target}` +
        (suppression.file ? ` in ${suppression.file}` : "") +
        `: ${suppression.reason}` +
        (suppression.expiresAt ? ` (expires ${suppression.expiresAt})` : ""),
    );
  }
}

function printList(store: MemoryStore, json: boolean): void {
  const suppressions = store.activeSuppressions();
  const recent = store.outcomes.slice(-20).reverse();
  if (json) {
    console.log(
      JSON.stringify(
        { suppressions, suppressionFileErrors: store.suppressionFileErrors, recentOutcomes: recent },
        null,
        2,
      ),
    );
    return;
  }
  for (const error of store.suppressionFileErrors) {
    console.log(
      `Warning: suppressions.md line ${error.line} (${error.entry}): ${error.message}`,
    );
  }
  if (suppressions.length === 0 && recent.length === 0) {
    console.log("Memory is empty: no suppressions, no outcomes recorded.");
    return;
  }
  console.log(`Active suppressions (${suppressions.length}):`);
  for (const suppression of suppressions) {
    console.log(
      `  ${suppression.id} [${suppression.source}] ${suppression.targetType} ` +
        `${suppression.target}${suppression.file ? ` in ${suppression.file}` : ""}: ` +
        `${suppression.reason}` +
        (suppression.expiresAt ? ` (expires ${suppression.expiresAt})` : " (no expiry)"),
    );
  }
  console.log(`Recent outcomes (${recent.length} of ${store.outcomes.length}):`);
  for (const record of recent) {
    console.log(
      `  ${record.ts} ${record.kind} [${record.rule}] ${record.file}:${record.line}` +
        (record.reasonClass ? ` (${record.reasonClass})` : ""),
    );
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const legacy = argv.find((arg) => arg.startsWith("--"));
  let command = argv[0] && !argv[0].startsWith("--") ? argv[0] : undefined;
  const rest = command ? argv.slice(1) : argv;
  if (!command && legacy) {
    command =
      legacy === "--status" ? "status"
      : legacy === "--insights" ? "status"
      : legacy === "--search" ? "search"
      : legacy === "--export" ? "export-legacy"
      : legacy === "--import" ? "import-legacy"
      : undefined;
  }
  if (!command || command === "help" || argv.includes("--help") || argv.includes("-h")) {
    console.log(MEMORY_USAGE);
    process.exit(command ? 0 : 2);
  }
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      project: { type: "string", default: process.cwd() },
      reason: { type: "string" },
      file: { type: "string" },
      "expires-days": { type: "string" },
      out: { type: "string" },
      yes: { type: "boolean", default: false },
      "to-file": { type: "boolean", default: false },
      author: { type: "string" },
      stdout: { type: "boolean", default: false },
      "cross-project": { type: "boolean", default: false },
      "no-cross-project": { type: "boolean", default: false },
      "global-path": { type: "string" },
      json: { type: "boolean", default: false },
      status: { type: "boolean", default: false },
      insights: { type: "boolean", default: false },
      search: { type: "string" },
      export: { type: "string" },
      import: { type: "string" },
      add: { type: "string" },
    },
  });
  const project = resolve(values.project as string);
  const json = values.json as boolean;
  // Read-only surfaces do not resurrect a forgotten store from old
  // receipts; check, swarm, and explicit ingest do the backfill.
  const storeExists = existsSync(join(project, ".reflex/memory/outcomes.jsonl"));
  const crossOverride = values["cross-project"]
    ? true
    : values["no-cross-project"]
      ? false
      : undefined;
  const store = MemoryStore.open(project, {
    ingest: command !== "forget" && command !== "ingest" && storeExists,
    config: {
      ...(crossOverride !== undefined ? { crossProject: crossOverride } : {}),
      ...(values["global-path"]
        ? { globalPath: values["global-path"] as string }
        : {}),
    },
  });

  switch (command) {
    case "status": {
      printStatus(store, json);
      return;
    }
    case "list": {
      printList(store, json);
      return;
    }
    case "search": {
      const query = (values.search ?? positionals[0] ?? "").toLowerCase();
      const matches = store.outcomes.filter((record) =>
        [record.rule, record.file, record.kind, record.reason ?? ""]
          .join(" ")
          .toLowerCase()
          .includes(query),
      );
      if (json) console.log(JSON.stringify(matches, null, 2));
      else if (matches.length === 0) console.log(`No outcomes match "${query}".`);
      else {
        for (const record of matches.slice(-50)) {
          console.log(`${record.ts} ${record.kind} [${record.rule}] ${record.file}:${record.line}`);
        }
      }
      return;
    }
    case "suppress": {
      const target = positionals[0];
      const reason = values.reason as string | undefined;
      if (!target || !reason) {
        console.error('Usage: reflex memory suppress <finding-id|rule> --reason "..."');
        process.exit(2);
      }
      // A 16-hex target matching a current finding is a finding
      // suppression; anything else is a rule suppression.
      const sensed = senseProject(project);
      const finding = sensed.findings.find((f) => f.id === target);
      if (values["to-file"]) {
        const expiresDays = values["expires-days"]
          ? Number(values["expires-days"])
          : undefined;
        try {
          const { created } = appendSuppressionToFile(store.suppressionsPath, {
            targetType: finding ? "finding" : "rule",
            target,
            file: (values.file as string | undefined) ?? finding?.file,
            reason,
            expires:
              expiresDays !== undefined
                ? new Date(Date.now() + expiresDays * 86_400_000).toISOString().slice(0, 10)
                : undefined,
            author: values.author as string | undefined,
          });
          store.loadSuppressionsFile();
          store.contributeFileSuppressions();
          store.refreshDigest();
          console.log(
            `${created ? "Created" : "Appended to"} ${store.suppressionsPath}: ` +
              `suppressed ${finding ? "finding" : "rule"} ${target} [file]: ${reason}`,
          );
        } catch (error) {
          console.error(error instanceof Error ? error.message : String(error));
          process.exit(1);
        }
        return;
      }
      const suppression = store.suppress({
        targetType: finding ? "finding" : "rule",
        target,
        file: (values.file as string | undefined) ?? finding?.file,
        category: finding?.category as Category | undefined,
        severity: finding?.severity as Severity | undefined,
        reason,
        expiresDays: values["expires-days"] ? Number(values["expires-days"]) : undefined,
      });
      console.log(
        `Suppressed ${suppression.targetType} ${suppression.target}` +
          (suppression.file ? ` in ${suppression.file}` : "") +
          `: ${suppression.reason}` +
          (suppression.expiresAt ? ` (expires ${suppression.expiresAt})` : ""),
      );
      return;
    }
    case "unsuppress": {
      const target = positionals[0];
      if (!target) {
        console.error("Usage: reflex memory unsuppress <finding-id|rule|suppression-id>");
        process.exit(2);
      }
      const changed = store.unsuppress(target);
      const inFile = store.fileSuppressions.some(
        (s) => s.target === target || s.id === target,
      );
      console.log(
        changed > 0
          ? `Removed ${changed} suppression(s) for ${target}.`
          : inFile
            ? `${target} is suppressed in ${store.suppressionsPath} [file]; ` +
              "remove that entry to unsuppress it."
            : `No active suppression matches ${target}.`,
      );
      if (changed === 0) process.exit(1);
      return;
    }
    case "decline": {
      const target = positionals[0];
      if (!target) {
        console.error("Usage: reflex memory decline <finding-id> [--reason \"...\"]");
        process.exit(2);
      }
      const sensed = senseProject(project);
      const finding = sensed.findings.find((f) => f.id === target);
      if (!finding) {
        console.error(`No current finding with id ${target} in ${project}.`);
        process.exit(1);
      }
      store.decline(finding, (values.reason as string | undefined) ?? "Declined by user");
      console.log(
        `Recorded user decline for [${finding.rule}] ${finding.file}:${finding.line}. ` +
          `Repeated declines can auto-suppress at threshold ${store.config.autoSuppressThreshold}` +
          (finding.category === "security" && finding.severity === "critical"
            ? " (never for critical security findings)"
            : "") +
          ".",
      );
      return;
    }
    case "digest": {
      if (!store.enabled) {
        console.error("Memory is disabled; no digest to generate.");
        process.exit(1);
      }
      if (values.stdout) {
        process.stdout.write(store.renderDigest());
        return;
      }
      if (!store.refreshDigest(true)) {
        console.error(store.digestWarning ?? "Could not write memory digest.");
        process.exit(1);
      }
      console.log(`Wrote memory digest to ${store.digestPath}.`);
      return;
    }
    case "ingest": {
      const result = store.ingestReceipts();
      console.log(
        `Ingested ${result.ingested} receipt(s), ${result.outcomes} outcome(s)` +
          (result.corrupt > 0 ? `, ${result.corrupt} corrupt receipt file(s) skipped` : "") +
          ".",
      );
      return;
    }
    case "export":
    case "export-legacy": {
      const data = JSON.stringify(store.exportData(), null, 2);
      const out = (values.out as string | undefined) ?? (values.export as string | undefined) ?? positionals[0];
      if (out) {
        writeFileSync(resolve(out), `${data}\n`);
        console.log(`Exported memory to ${resolve(out)}.`);
      } else {
        console.log(data);
      }
      return;
    }
    case "import":
    case "import-legacy": {
      const file = (values.import as string | undefined) ?? positionals[0];
      if (!file) {
        console.error("Usage: reflex memory import <file>");
        process.exit(2);
      }
      const parsed = JSON.parse(readFileSync(resolve(file), "utf-8"));
      const result = store.importData(parsed);
      console.log(
        `Imported ${result.outcomes} outcome(s) and ${result.suppressions} suppression(s).`,
      );
      return;
    }
    case "forget": {
      if (!values.yes) {
        console.error(
          `Refusing to delete ${store.dir} without --yes. ` +
            "Run: reflex memory forget --yes",
        );
        process.exit(2);
      }
      store.forget();
      console.log(
        `Deleted memory store at ${store.dir} (including the generated MEMORY.md digest). ` +
          `${store.suppressionsPath} is a human-owned project file and was kept.`,
      );
      return;
    }
    case "contribute": {
      if (!store.crossProjectEnabled) {
        console.error(
          "Cross-project learning is off for this project (the default). " +
            "Opt in with memory.crossProject in reflex.config.ts, " +
            "REFLEX_MEMORY_CROSS_PROJECT=1, or --cross-project.",
        );
        process.exit(2);
      }
      store.ingestReceipts();
      const result = store.contributeAll();
      if (json) console.log(JSON.stringify(result, null, 2));
      else {
        console.log(
          `Contributed ${result.contributed} new aggregate record(s) to ` +
            `${store.crossProjectStatus().globalPath} ` +
            `(${result.alreadyPresent} already present). Aggregates only: ` +
            "rule, category, severity, outcome kind, day, salted project key.",
        );
      }
      return;
    }
    case "suggestions": {
      if (positionals[0] === "dismiss") {
        const rule = positionals[1];
        if (!rule) {
          console.error("Usage: reflex memory suggestions dismiss <rule>");
          process.exit(2);
        }
        const dismissal = store.dismissSuggestion(rule);
        console.log(
          `Dismissed suggestion for ${rule} until ${dismissal.expiresAt}.`,
        );
        return;
      }
      if (!store.crossProjectEnabled) {
        console.log(
          "Cross-project learning is off for this project (the default), " +
            "so there are no suggestions. Opt in with --cross-project.",
        );
        return;
      }
      const sensed = senseProject(project);
      const suggestions = store.suggestions(sensed.findings);
      if (json) {
        console.log(JSON.stringify(suggestions, null, 2));
      } else if (suggestions.length === 0) {
        console.log("No suppression suggestions from other projects.");
      } else {
        for (const suggestion of suggestions) {
          console.log(
            `Suggestion (advisory, not applied): ${suggestion.rule} was declined or ` +
              `explicitly suppressed in ${suggestion.projects} other project(s) ` +
              `(declined in ${suggestion.declinedProjects}, suppressed in ` +
              `${suggestion.suppressedProjects}). To suppress here: ` +
              `${suggestion.command} (dismiss: reflex memory suggestions ` +
              `dismiss ${suggestion.rule})`,
          );
        }
      }
      return;
    }
    case "global": {
      const sub = positionals[0];
      const config = resolveMemoryConfig({
        ...(values["global-path"]
          ? { globalPath: values["global-path"] as string }
          : {}),
      });
      const global = GlobalMemoryStore.open(config.globalPath);
      if (sub === "status" || sub === undefined) {
        const status = global.status();
        if (json) {
          console.log(JSON.stringify(status, null, 2));
          return;
        }
        console.log("REFLEX GLOBAL MEMORY (cross-project aggregates)");
        console.log(`  Store: ${status.dir}`);
        console.log(`  Digest: ${status.digestPath} (generated, do not hand-edit)`);
        console.log(
          `  This project: cross-project ${store.crossProjectEnabled ? "on, contributes and reads" : "off, neither contributes nor reads"}`,
        );
        if (!status.exists || status.records === 0) {
          console.log("  Global memory is empty: no aggregates contributed yet.");
          return;
        }
        console.log(
          `  Aggregate records: ${status.records} from ${status.projects} project(s)`,
        );
        for (const [kind, count] of Object.entries(status.byKind).sort()) {
          console.log(`    ${kind}: ${count}`);
        }
        if (status.corruptLines > 0) {
          console.log(`  Corrupt lines skipped: ${status.corruptLines}`);
        }
        for (const stats of status.rules) {
          console.log(
            `    ${stats.rule}: ${stats.projects} project(s), ` +
              `${stats.verifiedResolved} verified-resolved, ` +
              `${stats.vetoOrDeclined} vetoed/declined, precision ` +
              `${stats.precision === null ? "n/a" : stats.precision.toFixed(2)}`,
          );
        }
        return;
      }
      if (sub === "export") {
        const data = JSON.stringify(global.exportData(), null, 2);
        const out = values.out as string | undefined;
        if (out) {
          writeFileSync(resolve(out), `${data}\n`);
          console.log(`Exported global aggregates to ${resolve(out)}.`);
        } else {
          console.log(data);
        }
        return;
      }
      if (sub === "forget") {
        if (!values.yes) {
          console.error(
            `Refusing to delete ${global.dir} without --yes. ` +
              "Run: reflex memory global forget --yes",
          );
          process.exit(2);
        }
        global.forget();
        console.log(`Deleted global memory store at ${global.dir}, salt included.`);
        return;
      }
      if (sub === "forget-project") {
        const key = global.projectKey(project);
        if (key === null) {
          console.log("This project has no contributions in the global store.");
          return;
        }
        const removed = global.forgetProject(key);
        console.log(
          `Removed ${removed} aggregate record(s) contributed by this project.`,
        );
        return;
      }
      console.error(
        "Usage: reflex memory global status|export|forget|forget-project",
      );
      process.exit(2);
      return;
    }
    default: {
      console.error(`Unknown memory command: ${command}\n\n${MEMORY_USAGE}`);
      process.exit(2);
    }
  }
}

if (import.meta.main) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
