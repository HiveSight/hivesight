import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LlmClient } from "@/engine/elicit";
import { runEstimate } from "@/engine/run";
import type { Cell, CellTable, RunResult } from "@/engine/types";
import { Results } from "../results";

const base = { income: "$25k-$74,999", n: 10 } as const;
// Made-up cells, 100 people in all. The 65+ men are the cell a run can lose:
// 80% then answers, and 75% of those people have housing data.
const cells: Cell[] = [
  { ...base, age: "18-29", sex: "women", weight: 45, detailed: true, tenure: "homeowners" },
  { ...base, age: "30-44", sex: "men", weight: 15, detailed: true, tenure: "renters or other housing" },
  { ...base, age: "45-64", sex: "women", weight: 20, detailed: false },
  { ...base, age: "65+", sex: "men", weight: 20, detailed: false },
] as Cell[];

vi.mock("@/engine/data", async (original) => ({
  ...(await original<typeof import("@/engine/data")>()),
  loadGeography: async () => ({
    table: { datasetVersion: "made-up", geography: "US", totalWeight: 100, cells } as CellTable,
    samples: [],
    samplePool: "pps",
  }),
}));

/** Answers every cell but the `failing` one (0-based call order). */
async function run(failing: number | null): Promise<RunResult> {
  let call = 0;
  const llm: LlmClient = {
    complete: async () => (call++ === failing ? "not json" : '{"yes": 60, "no": 40}'),
  };
  return runEstimate(
    {
      question: "Do you support a four-day work week?",
      format: { kind: "binary" },
      audience: { geography: { type: "national", value: "US", label: "United States" }, filters: {} },
      model: "gpt-6-luna",
      verbatimCount: 0,
      seed: 1,
    },
    llm
  );
}

/** The result as a run saved before October 2026 stored it. */
function savedBeforeCoverage(result: RunResult): RunResult {
  const old = JSON.parse(JSON.stringify(result));
  delete old.provenance.mode;
  delete old.provenance.elicitedWeight;
  delete old.provenance.elicitedShare;
  for (const s of old.subgroups) delete s.audienceCoverage;
  return old;
}

/** Each breakdown's heading with its coverage label, as the page shows it. */
function headings(result: RunResult): Record<string, string> {
  const html = renderToStaticMarkup(createElement(Results, { result, runId: null }));
  const found = html.matchAll(/<p class="eyebrow mb-2">([^<]*)(?:<span[^>]*>([^<]*)<\/span>)?<\/p>/g);
  return Object.fromEntries([...found].map(([, dimension, label]) => [dimension, label ?? ""]));
}

function findButton(node: ReactNode, text: string): ReactElement<{ onClick: () => void }> | null {
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findButton(child, text);
      if (hit) return hit;
    }
    return null;
  }
  if (!isValidElement<{ children?: ReactNode; onClick: () => void }>(node)) return null;
  const { children } = node.props;
  if (node.type === "button" && [children].flat().some((c) => typeof c === "string" && c.includes(text))) {
    return node;
  }
  return findButton(children, text);
}

/** What the "Download JSON" button writes. */
async function download(result: RunResult): Promise<RunResult> {
  let tree: ReactNode;
  renderToStaticMarkup(
    createElement(() => {
      tree = Results({ result, runId: null });
      return null;
    })
  );
  let blob: Blob | undefined;
  vi.stubGlobal("document", { createElement: () => ({ click() {} }) });
  vi.spyOn(URL, "createObjectURL").mockImplementation((b) => ((blob = b as Blob), "blob:x"));
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  findButton(tree, "Download JSON")!.props.onClick();
  return JSON.parse(await blob!.text());
}

const housing = (result: RunResult) => result.subgroups.find((s) => s.dimension === "Housing")!;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("subgroup coverage", () => {
  it("counts failed cells and cells without the subgroup's data as not covered", async () => {
    const result = await run(3);
    expect(result.provenance.elicitedShare).toBeCloseTo(0.8, 12);
    expect(housing(result).coverage).toBeCloseTo(0.75, 12);
    expect(headings(result)).toEqual({
      Age: "covers 80% of audience",
      Sex: "covers 80% of audience",
      Housing: "covers 60% of audience",
    });
  });

  it("exports the share the label prints", async () => {
    const result = await run(3);
    expect(housing(result).audienceCoverage).toBeCloseTo(0.6, 12);
    expect(housing(await download(result)).audienceCoverage).toBeCloseTo(0.6, 12);
    // A run saved before the field existed gets it on download.
    const saved: RunResult = JSON.parse(JSON.stringify(result));
    for (const s of saved.subgroups) delete s.audienceCoverage;
    expect(housing(await download(saved)).audienceCoverage).toBeCloseTo(0.6, 12);
  });

  it("labels only the missing data when every cell answered", async () => {
    const result = await run(null);
    const expected = { Age: "", Sex: "", Housing: "covers 60% of audience" };
    expect(headings(result)).toEqual(expected);
    expect(headings(savedBeforeCoverage(result))).toEqual(expected);
  });

  it("says a saved run with failed cells didn't record its coverage", async () => {
    const saved = savedBeforeCoverage(await run(3));
    expect(headings(saved)).toEqual({
      Age: "share of audience covered not recorded",
      Sex: "share of audience covered not recorded",
      Housing: "share of audience covered not recorded",
    });
    expect(housing(await download(saved)).audienceCoverage).toBeNull();
  });

  it("leaves simulated-people runs as they are", async () => {
    const result = await run(3);
    const people: RunResult = {
      ...result,
      subgroups: result.subgroups.map((s) => ({ ...s, coverage: 1 })),
      provenance: {
        ...result.provenance,
        mode: "individual",
        cellCount: 0,
        cellFailures: 0,
        people: { eligible: 100, asked: 100, answered: 80, pool: "pps" },
      },
    };
    for (const s of people.subgroups) delete s.audienceCoverage;
    expect(headings(people)).toEqual({ Age: "", Sex: "", Housing: "" });
    expect(await download(people)).toEqual(people);
  });
});
