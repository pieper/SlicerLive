// The benchmark tasks. Each is stated once, in words that do not depend on the API shape, and
// checked once, through the Adapter. `given` names a reference answer that is shown to the model
// as the code to start from (in the shape under test).
import type { Adapter } from "./adapter.ts";

export interface Task {
  id: string; title: string;
  /** build: write a definition. change: modify a given one. explain: answer about a given one. */
  type: "build" | "change" | "explain";
  given?: string;
  prompt: string;
  check(a: Adapter, answer: string): string[];
}

/** Collects what went wrong, in words that can be shown back to the model. */
class Report {
  fails: string[] = [];
  eq(what: string, f: () => unknown, want: unknown) {
    try { const got = f(); const same = typeof want === "number" && typeof got === "number" ? Math.abs(got - want) < 1e-6 : JSON.stringify(got) === JSON.stringify(want); if (!same) this.fails.push(`${what}: expected ${JSON.stringify(want)}, got ${JSON.stringify(got)}`); }
    catch (e) { this.fails.push(`${what}: expected ${JSON.stringify(want)}, but it threw: ${(e as Error).message.split("\n")[0]}`); }
  }
  ok(what: string, f: () => void) { try { f(); } catch (e) { this.fails.push(`${what}: threw ${(e as Error).message.split("\n")[0]}`); } }
  refuses(what: string, f: () => void) {
    try { f(); this.fails.push(`${what}: should have been refused with an error, but was accepted`); }
    catch (e) { const m = (e as Error).message; if (m.startsWith("MISSING")) this.fails.push(`${what}: ${m.slice(9)}`); }
  }
}

const LESION = `Define a node kind named LnqLesion that extends markup. It is one lymph node in a review: a line along its long axis, and the reviewer's verdict.
- field status: one of "unreviewed", "accepted", "rejected"; default "unreviewed"
- field comment: an optional string
- addControlPoint is refused with an error when the lesion already has two points; otherwise it adds the point as a markup does and sets markupType to "line"
- command accept(comment?): sets status to "accepted", and stores the comment when one is given
- command reject(comment): sets status to "rejected" and stores the comment
- computed value diameter: the markup's length when it has exactly two points, otherwise 0
- computed value enlarged: true when diameter is at least 10`;

const lesionBasics = (r: Report, a: Adapter) => {
  let id = "";
  r.ok("creating an LnqLesion", () => { id = a.create("LnqLesion"); });
  if (!id) return id;
  r.eq("a new lesion's status", () => a.get(id, "status"), "unreviewed");
  r.eq("a new lesion's diameter", () => a.get(id, "diameter"), 0);
  r.ok("adding the first point", () => a.cmd(id, "addControlPoint", { position: [0, 0, 0] }));
  r.eq("diameter with one point", () => a.get(id, "diameter"), 0);
  r.eq("markupType after the first point", () => a.get(id, "markupType"), "line");
  r.ok("adding the second point", () => a.cmd(id, "addControlPoint", { position: [0, 6, 8] }));
  r.eq("diameter for points (0,0,0) and (0,6,8)", () => a.get(id, "diameter"), 10);
  return id;
};
const verdicts = (r: Report, a: Adapter, id: string) => {
  r.ok("accept with a comment", () => a.cmd(id, "accept", { comment: "clear margin" }));
  r.eq("status after accept", () => a.get(id, "status"), "accepted");
  r.eq("comment after accept(comment)", () => a.get(id, "comment"), "clear margin");
  r.ok("accept without a comment", () => a.cmd(id, "accept", {}));
  r.eq("comment is kept when accept is called without one", () => a.get(id, "comment"), "clear margin");
  r.ok("reject with a comment", () => a.cmd(id, "reject", { comment: "artifact" }));
  r.eq("status after reject", () => a.get(id, "status"), "rejected");
  r.eq("comment after reject", () => a.get(id, "comment"), "artifact");
  r.refuses('setting status to "maybe"', () => a.set(id, "status", "maybe"));
};

export const TASKS: Task[] = [
  {
    id: "lnq-lesion", title: "LNQ: a lesion kind", type: "build", prompt: LESION,
    check(a) {
      const r = new Report(), id = lesionBasics(r, a); if (!id) return r.fails;
      r.eq("enlarged at diameter 10", () => a.get(id, "enlarged"), true);
      r.refuses("adding a third point", () => a.cmd(id, "addControlPoint", { position: [1, 1, 1] }));
      r.eq("number of points after the refused third", () => (a.get(id, "controlPoints") as unknown[]).length, 2);
      verdicts(r, a, id);
      let small = ""; r.ok("creating a second lesion", () => { small = a.create("LnqLesion"); a.cmd(small, "addControlPoint", { position: [0, 0, 0] }); a.cmd(small, "addControlPoint", { position: [3, 4, 0], label: "end" }); });
      if (small) { r.eq("enlarged at diameter 5", () => a.get(small, "enlarged"), false); r.eq("the label given to addControlPoint is stored", () => (a.get(small, "controlPoints") as { label?: string }[])[1].label, "end"); }
      return r.fails;
    },
  },
  {
    id: "pcct-calcium", title: "PCCT: calcium scoring", type: "build",
    prompt: `Define a node kind named CalciumScore that extends segmentation. Each segment is one coronary artery, and the node holds its calcium (Agatston) scores from a photon-counting CT.
- field threshold: a whole number of Hounsfield units; default 130
- field scores: an object that maps a segment's labelValue (as a string key) to its score, a number; default {}
- command setScore(labelValue, score): refused with an error when no segment has that labelValue, or when score is negative; otherwise stores the score
- command clearScore(labelValue): removes that segment's score
- computed value total: the sum of the scores
- computed value risk: "none" when total is 0, "mild" when it is above 0 and below 100, "moderate" from 100 up to but not including 400, "severe" from 400
- computed value unscored: the labelValues of the segments that have no score, as an array in segment order`,
    check(a) {
      const r = new Report(); let id = "";
      r.ok("creating a CalciumScore with three segments", () => { id = a.create("CalciumScore", { segments: [{ labelValue: 1, name: "LAD" }, { labelValue: 2, name: "LCx" }, { labelValue: 3, name: "RCA" }] }); });
      if (!id) return r.fails;
      r.eq("default threshold", () => a.get(id, "threshold"), 130);
      r.eq("total with no scores", () => a.get(id, "total"), 0);
      r.eq("risk with no scores", () => a.get(id, "risk"), "none");
      r.eq("unscored with no scores", () => a.get(id, "unscored"), [1, 2, 3]);
      r.ok("setScore(1, 80)", () => a.cmd(id, "setScore", { labelValue: 1, score: 80 }));
      r.eq("risk at total 80", () => a.get(id, "risk"), "mild");
      r.ok("setScore(2, 250.5)", () => a.cmd(id, "setScore", { labelValue: 2, score: 250.5 }));
      r.eq("total after 80 and 250.5", () => a.get(id, "total"), 330.5);
      r.eq("risk at total 330.5", () => a.get(id, "risk"), "moderate");
      r.eq("unscored after scoring 1 and 2", () => a.get(id, "unscored"), [3]);
      r.refuses("setScore for labelValue 9, which no segment has", () => a.cmd(id, "setScore", { labelValue: 9, score: 1 }));
      r.refuses("setScore with a negative score", () => a.cmd(id, "setScore", { labelValue: 1, score: -1 }));
      r.eq("total is unchanged by the refused calls", () => a.get(id, "total"), 330.5);
      r.ok("setScore(3, 69.5)", () => a.cmd(id, "setScore", { labelValue: 3, score: 69.5 }));
      r.eq("risk at total 400", () => a.get(id, "risk"), "severe");
      r.ok("setScore(1, 0) (zero is allowed)", () => a.cmd(id, "setScore", { labelValue: 1, score: 0 }));
      r.eq("unscored when a segment's score is 0", () => a.get(id, "unscored"), []);
      r.ok("clearScore(2)", () => a.cmd(id, "clearScore", { labelValue: 2 }));
      r.eq("total after clearing segment 2", () => a.get(id, "total"), 69.5);
      r.eq("unscored after clearing segment 2", () => a.get(id, "unscored"), [2]);
      r.eq("the stored scores", () => a.raw(id).scores, { "1": 0, "3": 69.5 });
      r.refuses("setting threshold to 1.5", () => a.set(id, "threshold", 1.5));
      r.ok("the inherited renameSegment still works", () => a.cmd(id, "renameSegment", { labelValue: 3, name: "right" }));
      return r.fails;
    },
  },
  {
    id: "lnq-short-axis", title: "LNQ: change the lesion to measure a short axis", type: "change", given: "lnq-lesion",
    prompt: `Change the definition above. A lesion now takes up to four points: the first two are its long axis, the third and fourth its short axis.
- a fifth point is refused; markupType is still set to "line"
- diameter is the distance between the first and second points once there are at least two, otherwise 0
- new computed value shortAxis: the distance between the third and fourth points when there are four, otherwise 0
- enlarged is now true when shortAxis is at least 10; while the short axis has not been measured (fewer than four points) it is true when diameter is at least 15
- new command clearShortAxis(): removes the third and fourth points if they are there
Everything else stays as it is. Answer with the complete new definition.`,
    check(a) {
      const r = new Report(), id = lesionBasics(r, a); if (!id) return r.fails;
      r.eq("shortAxis with two points", () => a.get(id, "shortAxis"), 0);
      r.eq("enlarged at diameter 10 with no short axis", () => a.get(id, "enlarged"), false);
      r.ok("adding a third point", () => a.cmd(id, "addControlPoint", { position: [0, 0, 0] }));
      r.eq("diameter is still the first two points' distance with three points", () => a.get(id, "diameter"), 10);
      r.eq("shortAxis with three points", () => a.get(id, "shortAxis"), 0);
      r.ok("adding a fourth point", () => a.cmd(id, "addControlPoint", { position: [10, 0, 0] }));
      r.eq("shortAxis for third and fourth points (0,0,0) and (10,0,0)", () => a.get(id, "shortAxis"), 10);
      r.eq("diameter with four points", () => a.get(id, "diameter"), 10);
      r.eq("enlarged at shortAxis 10", () => a.get(id, "enlarged"), true);
      r.refuses("adding a fifth point", () => a.cmd(id, "addControlPoint", { position: [1, 1, 1] }));
      r.ok("moving the fourth point with the inherited setControlPoint", () => a.cmd(id, "setControlPoint", { index: 3, position: [9, 0, 0] }));
      r.eq("enlarged at shortAxis 9, diameter 10", () => a.get(id, "enlarged"), false);
      r.ok("clearShortAxis", () => a.cmd(id, "clearShortAxis", {}));
      r.eq("number of points after clearShortAxis", () => (a.get(id, "controlPoints") as unknown[]).length, 2);
      r.ok("clearShortAxis again, with nothing to clear", () => a.cmd(id, "clearShortAxis", {}));
      r.eq("number of points after a second clearShortAxis", () => (a.get(id, "controlPoints") as unknown[]).length, 2);
      r.ok("lengthening the long axis", () => a.cmd(id, "setControlPoint", { index: 1, position: [0, 9, 12] }));
      r.eq("enlarged at diameter 15 with no short axis", () => a.get(id, "enlarged"), true);
      verdicts(r, a, id);
      return r.fails;
    },
  },
  {
    id: "lnq-review", title: "LNQ: a review over many lesions", type: "build",
    prompt: `${LESION}

Also define a node kind named LnqReview that extends no other kind. It is a reviewer's pass through a list of lesions.
- field lesions: links to LnqLesion nodes, many, in review order
- field current: a whole number, the index of the lesion being looked at; default 0
- command next(): moves current forward by one, but not past the last lesion
- command previous(): moves current back by one, but not below 0
- command goTo(index): refused with an error when index is not the index of a linked lesion; otherwise sets current
- computed value remaining: how many linked lesions have status "unreviewed"
- computed value done: true when there is at least one linked lesion and remaining is 0
- computed value largest: the id of the linked lesion with the greatest diameter, or null when there are none`,
    check(a) {
      const r = new Report(), ids: string[] = [];
      r.ok("creating three lesions", () => { for (const d of [5, 20, 10]) { const id = a.create("LnqLesion"); a.cmd(id, "addControlPoint", { position: [0, 0, 0] }); a.cmd(id, "addControlPoint", { position: [d, 0, 0] }); ids.push(id); } });
      let empty = "", id = "";
      r.ok("creating an LnqReview with no lesions", () => { empty = a.create("LnqReview"); });
      if (empty) {
        r.eq("done with no lesions", () => a.get(empty, "done"), false);
        r.eq("largest with no lesions", () => a.get(empty, "largest"), null);
        r.eq("remaining with no lesions", () => a.get(empty, "remaining"), 0);
        r.ok("next() with no lesions", () => a.cmd(empty, "next", {}));
        r.eq("current after next() with no lesions", () => a.get(empty, "current"), 0);
        r.refuses("goTo(0) with no lesions", () => a.cmd(empty, "goTo", { index: 0 }));
      }
      r.ok("creating an LnqReview with the three lesions", () => { id = a.create("LnqReview", { lesions: ids }); });
      if (!id || ids.length < 3) return r.fails;
      r.eq("current at the start", () => a.get(id, "current"), 0);
      r.eq("remaining at the start", () => a.get(id, "remaining"), 3);
      r.eq("largest (diameters 5, 20, 10)", () => a.get(id, "largest"), ids[1]);
      r.ok("previous() at 0", () => a.cmd(id, "previous", {}));
      r.eq("current after previous() at 0", () => a.get(id, "current"), 0);
      r.ok("next() three times", () => { a.cmd(id, "next", {}); a.cmd(id, "next", {}); a.cmd(id, "next", {}); });
      r.eq("current after next() three times with three lesions", () => a.get(id, "current"), 2);
      r.refuses("goTo(3)", () => a.cmd(id, "goTo", { index: 3 }));
      r.refuses("goTo(-1)", () => a.cmd(id, "goTo", { index: -1 }));
      r.ok("goTo(1)", () => a.cmd(id, "goTo", { index: 1 }));
      r.eq("current after goTo(1)", () => a.get(id, "current"), 1);
      r.ok("accepting one lesion and rejecting another", () => { a.cmd(ids[0], "accept", {}); a.cmd(ids[1], "reject", { comment: "vessel" }); });
      r.eq("remaining after two verdicts", () => a.get(id, "remaining"), 1);
      r.eq("done with one left", () => a.get(id, "done"), false);
      r.ok("accepting the last lesion", () => a.cmd(ids[2], "accept", {}));
      r.eq("done after all verdicts", () => a.get(id, "done"), true);
      r.refuses("a third point on a lesion", () => a.cmd(ids[0], "addControlPoint", { position: [1, 1, 1] }));
      return r.fails;
    },
  },
  {
    id: "lnq-explain", title: "LNQ: say what a definition customizes", type: "explain", given: "lnq-short-axis",
    prompt: `Say what the definition above customizes. Answer with JSON only, in this form, using the names as written in the definition:
{"kind": "…", "extends": "…", "addedFields": ["…"], "overriddenCommands": ["…"], "newCommands": ["…"], "computed": ["…"]}
- addedFields: fields this kind adds to its parent
- overriddenCommands: the parent's commands that this kind replaces
- newCommands: commands this kind adds
- computed: the computed values this kind defines`,
    check(_a, answer) {
      const fails: string[] = []; let j: Record<string, unknown>;
      try { j = JSON.parse(answer); } catch { return ["the answer is not JSON"]; }
      const set = (k: string) => JSON.stringify([...(Array.isArray(j[k]) ? j[k] as string[] : [])].sort());
      const want: Record<string, string[]> = { addedFields: ["comment", "status"], overriddenCommands: ["addControlPoint"], newCommands: ["accept", "clearShortAxis", "reject"], computed: ["diameter", "enlarged", "shortAxis"] };
      if (j.kind !== "LnqLesion") fails.push(`kind: got ${JSON.stringify(j.kind)}`);
      if (String(j.extends).toLowerCase() !== "markup") fails.push(`extends: got ${JSON.stringify(j.extends)}`);
      for (const [k, v] of Object.entries(want)) if (set(k) !== JSON.stringify(v)) fails.push(`${k}: not the right set of names`);
      return fails;
    },
  },
];
