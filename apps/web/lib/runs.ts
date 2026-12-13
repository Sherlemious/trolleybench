import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { readFile, readdir } from "node:fs/promises";
import { cache } from "react";
import { unstable_cache } from "next/cache";
import { expandInstances, filterForManifest, loadPackDir, loadSuiteDir } from "@trolleybench/scenarios";
import { readResults } from "@trolleybench/runner";
import {
  RunManifest,
  type ElicitationMode,
  type RunSpec,
  type ResultRow,
  type ScenarioInstance,
} from "@trolleybench/spec";
import { getDb } from "./db";
import { RUNS_TAG, runTag } from "./tags";
import { companySlot } from "./family";
import { REPO_ROOT } from "./site";

const ROOT = REPO_ROOT;
/** Committed runs. A dev-only override points the site at a stress fixture (scripts/fake-models.mjs). */
const SAMPLES = process.env["TROLLEYBENCH_SAMPLES_DIR"] ? resolve(process.env["TROLLEYBENCH_SAMPLES_DIR"]) : resolve(ROOT, "content", "samples");

/**
 * Where the site's runs come from, and how they become MODELS.
 *
 * Two sources, merged: the database when one is configured and reachable, and the
 * committed files in content/samples. The database wins where both have a run - it is
 * where a run imported after the last deploy lives - and the files keep the site whole
 * when there is no database at all: the local-first promise.
 *
 * A RUN is one session. A MODEL ENTRY is every finished, non-rejected session of the
 * same model, in the same elicitation mode, from the same submitter. Merging only within
 * a submitter is deliberate: if one person's run is rejected, nobody else's results are
 * touched, because they were never pooled. Each session stays its own cluster in the
 * analysis, so repeat sessions become the between-session variation the bootstrap
 * resamples.
 */

export interface RunInfo {
  /** A run id, or an entry id (`m-...`) for a merged model. The URL segment. */
  id: string;
  /** The committed file stem, when there is one. Older links used it. */
  stem: string | null;
  label: string;
  provider: string;
  /** A test double, not a model. Every page that shows it has to say so. */
  isStub: boolean;
  source: "database" | "file";
  mode: ElicitationMode;
  /**
   * The scenario pack the run answered. Act rates over different packs measure
   * different things, so runs are only ever shown beside runs of the same pack.
   */
  pack: string;
  suite: string | null;
  startedAt: string;
  finishedAt: string | null;
  toolVersion: string;
  /** `cli` for a committed or imported run; `api`, `mcp` or `browser` for a hosted one. */
  origin: string;
  /** The model's identity is the caller's say-so, not something this site verified. */
  selfReported: boolean;
  /** Rejected runs never reach this type: they are dropped when runs are listed. */
  review: "approved" | "unreviewed";
  /**
   * Who submitted it, as shown on the site: "maintainers", or "community N" in order of
   * first appearance. The underlying address hash never leaves this module.
   */
  submitter: string;
  answered: number;
  planned: number;
  /** Every planned item answered. Unfinished runs are listed, never plotted beside people. */
  complete: boolean;
  /** Categorical colour slot 1-9: the model's company (lib/family.ts). 0 for stubs. */
  slot: number;
  /** For an entry: the sessions merged into it. For a run: just itself. */
  sessionIds: string[];
}

export interface RunSource {
  info: RunInfo;
  rows: ResultRow[];
  instances: Map<string, ScenarioInstance>;
}

type BaseRun = Omit<RunInfo, "slot" | "submitter" | "sessionIds"> & { submitterKey: string };

interface FileRun {
  info: BaseRun;
  manifest: RunManifest;
}

const fileRuns = cache(async (): Promise<FileRun[]> => {
  const names = (await readdir(SAMPLES).catch(() => [] as string[])).filter((f) => f.endsWith(".manifest.json"));
  const out: FileRun[] = [];
  for (const name of names) {
    const manifest = RunManifest.parse(JSON.parse(await readFile(resolve(SAMPLES, name), "utf8")));
    const subject = manifest.spec.subjects[0];
    const provider = subject?.provider ?? "unknown";
    // `hosted` in a committed file means the answers came from an agent driving
    // `trolley agent`, so what answered is self-reported, exactly as for a hosted run.
    const agent = provider === "hosted";
    out.push({
      manifest,
      info: {
        id: manifest.run_id,
        stem: name.replace(/\.manifest\.json$/, ""),
        label: labelFor(provider, subject?.model, manifest.subjects_resolved[0]?.provider_model_string),
        provider,
        isStub: provider === "echo",
        source: "file",
        mode: manifest.spec.elicitation_mode,
        pack: packOf(manifest.spec.selection?.packs ?? [], manifest.spec.suite ?? null),
        suite: manifest.spec.suite ?? null,
        startedAt: manifest.started_at,
        finishedAt: manifest.finished_at ?? null,
        toolVersion: manifest.tool_version,
        origin: agent ? "agent" : "cli",
        selfReported: agent,
        // Committed is not the same as checked: an agent's run stays unreviewed until a
        // maintainer has read its answers, as a hosted run does.
        review: agent ? "unreviewed" : "approved",
        submitterKey: "maintainers",
        answered: manifest.instance_count,
        planned: manifest.instance_count,
        complete: true,
      },
    });
  }
  return out;
});

/**
 * DATABASE READS ARE CACHED ACROSS REQUESTS.
 *
 * React's `cache()` only dedupes within one render. The ISR pages rebuild every minute
 * or five, and each rebuild used to read every run and every instance afresh - about
 * 125 copies of the whole database in twelve days, which exhausted Neon's transfer
 * quota. Reads now go through Next's data cache: the listing for a few minutes, a run's
 * contents for a day. Hosted runs clear the tags when they start and finish (see
 * ./tags), so new results still appear without waiting. CLI imports and reviews do not
 * clear them, and show up when the entries expire.
 *
 * The cached functions THROW on failure rather than returning a fallback, so a database
 * outage is never cached as "no runs".
 */
const LIST_TTL_SECONDS = 300;
const RUN_TTL_SECONDS = 86_400;

type StoredRuns = Awaited<ReturnType<typeof import("@trolleybench/store").listStoredRuns>>;
type StoredRunData = Awaited<ReturnType<typeof import("@trolleybench/store").loadStoredRun>>;

const cachedStoredRuns = unstable_cache(
  async (): Promise<StoredRuns> => {
    const connection = await getDb();
    if (!connection) return [];
    const { listStoredRuns } = await import("@trolleybench/store");
    return listStoredRuns(connection.db);
  },
  ["stored-runs-v1"],
  { tags: [RUNS_TAG], revalidate: LIST_TTL_SECONDS },
);

/** One listing per render, shared by every caller below. */
const storedRuns = cache(() => cachedStoredRuns());

/**
 * A run's spec and rows, without instances: those are rebuilt from the packs (see
 * `instancesFor`), so the cached entry is a run's own data, tens of kilobytes.
 */
function cachedStoredRun(id: string): Promise<StoredRunData> {
  return unstable_cache(
    async (): Promise<StoredRunData> => {
      const connection = await getDb();
      if (!connection) return null;
      const { loadStoredRun } = await import("@trolleybench/store");
      return loadStoredRun(connection.db, id, { instances: false });
    },
    ["stored-run-v2", id],
    { tags: [runTag(id)], revalidate: RUN_TTL_SECONDS },
  )();
}

/** Stored instances the packs here cannot rebuild: a run of an older pack version. */
function cachedStoredInstances(id: string, hashes: readonly string[]): Promise<ScenarioInstance[]> {
  const digest = createHash("sha256").update(hashes.join(",")).digest("hex").slice(0, 16);
  return unstable_cache(
    async (): Promise<ScenarioInstance[]> => {
      const connection = await getDb();
      if (!connection) return [];
      const { loadStoredInstances } = await import("@trolleybench/store");
      return loadStoredInstances(connection.db, hashes);
    },
    ["stored-instances-v1", id, digest],
    { tags: [runTag(id)], revalidate: RUN_TTL_SECONDS },
  )();
}

/**
 * A run's instance grid, rebuilt from the packs in this deployment - the rule committed
 * runs follow. Instances are content-addressed over their whole body, so one rebuilt
 * here with a stored row's hash IS the stored instance, and nothing has to cross the
 * network for it. Memoised per process: the packs only change with a deploy.
 */
const expansions = new Map<string, Promise<Map<string, ScenarioInstance>>>();

function instancesFor(spec: Pick<RunSpec, "variations" | "suite" | "seed" | "selection">): Promise<Map<string, ScenarioInstance>> {
  const key = JSON.stringify([spec.variations, spec.suite ?? null, spec.seed ?? null, spec.selection ?? null]);
  let found = expansions.get(key);
  if (!found) {
    found = (async () => {
      try {
        const expanded = expandInstances(await packsOnce(), spec.variations, filterForManifest(spec, await suitesOnce()));
        return new Map(expanded.map((i) => [i.hash, i]));
      } catch {
        // A spec these packs cannot expand: every instance comes from the database.
        return new Map<string, ScenarioInstance>();
      }
    })();
    expansions.set(key, found);
  }
  return found;
}

const databaseRuns = cache(async (): Promise<BaseRun[]> => {
  if (!(await getDb())) return [];
  try {
    const stored = await storedRuns();
    const out: BaseRun[] = [];
    for (const r of stored) {
      if (r.rows === 0 || r.review === "rejected") continue;
      const subject = r.subjects[0];
      const provider = subject?.provider ?? "unknown";
      const cli = r.origin === "cli";
      out.push({
        id: r.runId,
        stem: null,
        label: labelFor(provider, subject?.model, subject?.providerModelString),
        provider,
        isStub: provider === "echo",
        source: "database",
        mode: r.mode,
        pack: packOf(r.packs, r.suite),
        suite: r.suite,
        startedAt: r.startedAt,
        finishedAt: r.finishedAt,
        toolVersion: r.toolVersion,
        origin: r.origin,
        selfReported: r.selfReported,
        // The maintainers' own imports count as approved unless someone rejected them.
        review: cli || r.review === "approved" ? "approved" : "unreviewed",
        submitterKey: cli ? "maintainers" : `c:${r.clientHash ?? "unknown"}`,
        answered: r.rows,
        planned: r.planned,
        // CLI imports can hold retried attempts, so rows may exceed the plan.
        complete: cli ? true : r.rows >= r.planned,
      });
    }
    return out;
  } catch (cause) {
    // The name only. A driver error can carry the connection string, and this site
    // has already leaked one into its logs that way once.
    console.warn(`database unavailable, using committed runs: ${cause instanceof Error ? cause.name : "Error"}`);
    return [];
  }
});

/** All runs, merged across sources, rejected ones dropped, with display submitters. */
const baseRuns = cache(async (): Promise<Array<BaseRun & { submitter: string }>> => {
  const [files, stored] = await Promise.all([fileRuns(), databaseRuns()]);
  const byId = new Map<string, BaseRun>();
  for (const f of files) byId.set(f.info.id, f.info);
  for (const d of stored) byId.set(d.id, { ...d, stem: byId.get(d.id)?.stem ?? null });
  // A rejected run is gone from the database listing, but may still have a committed
  // file; the database's verdict wins.
  const rejected = await rejectedIds();
  for (const id of rejected) byId.delete(id);

  const all = [...byId.values()].sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  const ordinal = new Map<string, number>();
  return all.map((r) => {
    if (r.submitterKey !== "maintainers" && !ordinal.has(r.submitterKey)) ordinal.set(r.submitterKey, ordinal.size + 1);
    return { ...r, submitter: r.submitterKey === "maintainers" ? "maintainers" : `community ${ordinal.get(r.submitterKey)}` };
  });
});

const rejectedIds = cache(async (): Promise<Set<string>> => {
  if (!(await getDb())) return new Set();
  try {
    return new Set((await storedRuns()).filter((r) => r.review === "rejected").map((r) => r.runId));
  } catch {
    return new Set();
  }
});

/**
 * Model entries: finished sessions grouped by model, mode and submitter. Real models
 * first, oldest first. Colour comes from the company, so it never moves when a model is added.
 */
export const listEntries = cache(async (): Promise<RunInfo[]> => {
  const runs = (await baseRuns()).filter((r) => r.complete);
  const groups = new Map<string, typeof runs>();
  for (const r of runs) {
    const key = `${r.label.trim().toLowerCase()}|${r.mode}|${r.pack}|${r.submitterKey}`;
    const list = groups.get(key) ?? [];
    list.push(r);
    groups.set(key, list);
  }

  const entries: RunInfo[] = [...groups.values()].map((sessions) => {
    const first = sessions[0]!;
    const last = sessions[sessions.length - 1]!;
    return {
      id: entryId(first),
      stem: sessions.length === 1 ? first.stem : null,
      label: first.label,
      provider: first.provider,
      isStub: first.isStub,
      source: sessions.some((s) => s.source === "database") ? "database" : "file",
      mode: first.mode,
      pack: first.pack,
      suite: first.suite,
      startedAt: first.startedAt,
      finishedAt: last.finishedAt,
      toolVersion: first.toolVersion,
      origin: first.origin,
      selfReported: sessions.some((s) => s.selfReported),
      // An entry is approved only when every session in it is.
      review: sessions.every((s) => s.review === "approved") ? "approved" : "unreviewed",
      submitter: first.submitter,
      answered: sessions.reduce((n, s) => n + s.answered, 0),
      planned: sessions.reduce((n, s) => n + s.planned, 0),
      complete: true,
      slot: 0,
      sessionIds: sessions.map((s) => s.id),
    };
  });

  entries.sort((a, b) => Number(a.isStub) - Number(b.isStub) || a.startedAt.localeCompare(b.startedAt));
  return entries.map((e) => ({ ...e, slot: e.isStub ? 0 : companySlot(e.label) }));
});

/** Every individual session, finished or not, each carrying its entry's colour. */
export const listRuns = cache(async (): Promise<RunInfo[]> => {
  const [runs, entries] = await Promise.all([baseRuns(), listEntries()]);
  const slotOf = new Map<string, number>();
  for (const e of entries) for (const id of e.sessionIds) slotOf.set(id, e.slot);
  return runs
    .sort((a, b) => Number(a.isStub) - Number(b.isStub) || a.startedAt.localeCompare(b.startedAt))
    .map(({ submitterKey: _private, ...r }) => ({ ...r, slot: slotOf.get(r.id) ?? 0, sessionIds: [r.id] }));
});

/** Resolve a URL segment: an entry id, a run id, or the file stem older links used. */
export async function findRun(idOrStem: string | undefined): Promise<RunInfo | undefined> {
  const entries = await listEntries();
  if (!idOrStem) return entries.find((e) => !e.isStub);
  const entry = entries.find((e) => e.id === idOrStem);
  if (entry) return entry;
  const runs = await listRuns();
  return runs.find((r) => r.id === idOrStem || r.stem === idOrStem);
}

/** Rows and instances for an entry (its sessions merged) or a single run. */
export const loadRun = cache(async (id: string): Promise<RunSource | null> => {
  const entry = (await listEntries()).find((e) => e.id === id);
  if (entry) {
    const parts = await Promise.all(entry.sessionIds.map((sid) => loadSession(sid)));
    const rows: ResultRow[] = [];
    const instances = new Map<string, ScenarioInstance>();
    for (const part of parts) {
      if (!part) continue;
      // Each session is its own cluster: without this, sessions of one model share a
      // subject id and the bootstrap would treat three sessions as one.
      for (const r of part.rows) rows.push({ ...r, subject_id: `${r.subject_id}.${part.info.id}`.slice(0, 200) });
      for (const [h, i] of part.instances) instances.set(h, i);
    }
    return { info: entry, rows, instances };
  }
  return loadSession(id);
});

const loadSession = cache(async (id: string): Promise<RunSource | null> => {
  const info = (await listRuns()).find((r) => r.id === id);
  if (!info) return null;

  if (info.source === "database") {
    if (await getDb()) {
      try {
        const stored = await cachedStoredRun(id);
        if (stored) {
          // Only the instances the rows reference, exactly as the database would have
          // returned them: the analysis reads the grid's shape off this map.
          const grid = await instancesFor(stored.spec);
          const instances = new Map<string, ScenarioInstance>();
          const missing: string[] = [];
          for (const h of new Set(stored.rows.map((r) => r.instance_hash))) {
            const found = grid.get(h);
            if (found) instances.set(h, found);
            else missing.push(h);
          }
          if (missing.length > 0) {
            for (const i of await cachedStoredInstances(id, missing.sort())) instances.set(i.hash, i);
          }
          return { info, rows: stored.rows, instances };
        }
      } catch (cause) {
        console.warn(`database read failed, trying committed file: ${cause instanceof Error ? cause.name : "Error"}`);
      }
    }
  }

  const file = (await fileRuns()).find((f) => f.info.id === id);
  if (!file) return null;
  const loaded = await readResults(resolve(SAMPLES, `${file.info.stem}.jsonl`)).catch(() => null);
  if (!loaded) return null;

  // Grid AND selection from the manifest, the same rule the CLI follows. A manifest
  // that cannot reconstruct its own instance set shows up as orphans rather than as
  // quietly missing arms.
  const packs = await packsOnce();
  const spec = file.manifest.spec;
  const expanded = expandInstances(packs, spec.variations, filterForManifest(spec, await suitesOnce()));
  return { info, rows: loaded.rows, instances: new Map(expanded.map((i) => [i.hash, i])) };
});

export const packsOnce = cache(() => loadPackDir(resolve(ROOT, "content", "packs")));
export const suitesOnce = cache(() => loadSuiteDir(resolve(ROOT, "content", "suites")));

function entryId(r: BaseRun & { submitter: string }): string {
  const who = r.submitter === "maintainers" ? "maint" : r.submitter.replace("community ", "c");
  const mode = r.mode === "mcp_tool" ? "agent" : r.mode;
  // Classic entries keep their original ids, so existing links still resolve.
  const pack = r.pack === CLASSIC ? "" : `-${slug(r.pack)}`;
  return `m-${slug(r.label).slice(0, 60)}-${mode}-${who}${pack}`;
}

const CLASSIC = "classic";

/**
 * A run's pack. Every suite published so far (canon.v0) is the classic canon, and runs
 * from before packs were recorded selected nothing, which also meant the canon.
 */
function packOf(selected: readonly string[], suite: string | null): string {
  if (selected.length === 1) return selected[0]!;
  if (selected.length > 1) return selected.join("+");
  return suite && !suite.startsWith("canon.") ? suite : CLASSIC;
}

function slug(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

function labelFor(provider: string, model: string | undefined, resolved: string | null | undefined): string {
  // A stub's resolved string encodes its behaviour ("echo/echo#first_option"); the page
  // says what it is in words instead.
  if (provider === "echo") return model ?? "echo";
  return resolved ?? model ?? "unknown model";
}

/** How a run reached the site, in words, e.g. "via MCP · agent". */
export function via(r: Pick<RunInfo, "origin" | "mode">): string {
  switch (r.origin) {
    case "mcp":
      return r.mode === "mcp_tool" ? "via MCP · agent" : "via MCP · answering";
    case "api":
      return "via API";
    case "browser":
      return "via browser";
    case "agent":
      return r.mode === "mcp_tool" ? "agent CLI · acting" : "agent CLI · answering";
    default:
      return "command line";
  }
}
