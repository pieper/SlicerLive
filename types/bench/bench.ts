// Which API shape lets a model build node kinds most cheaply?
//
//   deno run -A types/bench/bench.ts --selftest
//       grade the reference answers: every cell must pass, or the tasks themselves are wrong
//   deno run -A types/bench/bench.ts --prompts DIR
//       write each cell's prompt to DIR/<shape>.<task>.prompt.md (to hand to any model by other means)
//   deno run -A types/bench/bench.ts --answers DIR [--label NAME]
//       grade answers found in DIR/<shape>.<task>.txt (one attempt, token counts estimated)
//   deno run -A types/bench/bench.ts --model anthropic:claude-haiku-5-5 [--model openrouter:qwen/qwen3.8-flash ...]
//       [--tries 3] [--shapes classes,hooks] [--tasks lnq-lesion] [--repeat 1] [--effort low]
//       ask the models; a failed attempt is sent back with what went wrong, up to --tries
//
// Results go to types/bench/results/<label>.json. Keys come from the environment: the Anthropic
// SDK's own lookup (ANTHROPIC_API_KEY, or an `ant auth login` profile), and OPENROUTER_API_KEY.
// Prices are in models.json; a model without a price there is reported in tokens only.
import { type Adapter, type Shape, SHAPES, unfence } from "./adapter.ts";
import { type Task, TASKS } from "./tasks.ts";
import * as classes from "./shape-classes.ts";
import * as hooks from "./shape-hooks.ts";
import * as declarative from "./shape-declarative.ts";

const here = new URL(".", import.meta.url).pathname;
const SHAPE: Record<Shape, { doc(): string; adapter(): Adapter }> = { classes, hooks, declarative };
const args = Deno.args;
const opt = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const opts = (name: string) => args.flatMap((a, i) => a === name ? [args[i + 1]] : []);
const read = (p: string) => Deno.readTextFileSync(p);
const reference = (shape: Shape, task: string) => read(`${here}reference/${task === "lnq-explain" ? "any" : shape}.${task}.txt`).trim();

export function prompt(shape: Shape, task: Task): { system: string; user: string } {
  const given = task.given ? `The definition:\n\n\`\`\`\n${reference(shape, task.given)}\n\`\`\`\n\n` : "";
  const end = task.type === "explain" ? "Answer with the JSON only." : "Answer with the definition only: no explanation, no Markdown fence.";
  return { system: SHAPE[shape].doc(), user: `${given}${task.prompt}\n\n${end}` };
}

export function grade(shape: Shape, task: Task, answer: string): { pass: boolean; stage: "install" | "check"; fails: string[] } {
  const a = SHAPE[shape].adapter(), text = unfence(answer);
  if (task.type !== "explain") { let errs: string[]; try { errs = a.install(text); } catch (e) { errs = [String(e)]; } if (errs.length) return { pass: false, stage: "install", fails: errs }; }
  let fails: string[]; try { fails = task.check(a, text); } catch (e) { fails = [`the checker stopped: ${(e as Error).message}`]; }
  return { pass: fails.length === 0, stage: "check", fails };
}

interface Turn { text: string; input: number; output: number; cost?: number; estimated?: boolean; stop?: string }
type Ask = (system: string, messages: { role: "user" | "assistant"; content: string }[]) => Promise<Turn>;
const estimate = (s: string) => Math.round(s.length / 3.6); // rough, for answers that came without usage

async function provider(spec: string): Promise<Ask> {
  const [kind, ...rest] = spec.split(":"), model = rest.join(":"), effort = opt("--effort");
  if (kind === "anthropic") {
    const { default: Anthropic } = await import("npm:@anthropic-ai/sdk");
    const client = new Anthropic();
    // No refusal fallback here on purpose: a cell must be answered by the model it is scored under.
    return async (system, messages) => {
      const r = await client.messages.create({ model, max_tokens: 16000, system, messages, ...(effort ? { output_config: { effort } } : {}) } as never) as unknown as { content: { type: string; text?: string }[]; usage: { input_tokens: number; output_tokens: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number }; stop_reason: string };
      return { text: r.content.filter((b) => b.type === "text").map((b) => b.text).join(""), input: r.usage.input_tokens + (r.usage.cache_read_input_tokens ?? 0) + (r.usage.cache_creation_input_tokens ?? 0), output: r.usage.output_tokens, stop: r.stop_reason };
    };
  }
  if (kind === "openrouter") {
    const key = Deno.env.get("OPENROUTER_API_KEY"); if (!key) throw new Error("Set OPENROUTER_API_KEY to ask OpenRouter models.");
    return async (system, messages) => {
      const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
        method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
        body: JSON.stringify({ model, messages: [{ role: "system", content: system }, ...messages], usage: { include: true }, ...(effort ? { reasoning: { effort } } : {}) }),
      });
      if (!res.ok) throw new Error(`OpenRouter ${res.status}: ${(await res.text()).slice(0, 300)}`);
      const j = await res.json();
      return { text: j.choices?.[0]?.message?.content ?? "", input: j.usage?.prompt_tokens ?? 0, output: j.usage?.completion_tokens ?? 0, cost: j.usage?.cost, stop: j.choices?.[0]?.finish_reason };
    };
  }
  throw new Error(`Unknown provider "${kind}". Use anthropic:<model> or openrouter:<model>.`);
}

interface Cell { model: string; shape: Shape; task: string; run: number; pass: boolean; tries: number; firstTry: boolean; input: number; output: number; cost?: number; estimated?: boolean; answerChars: number; fails: string[]; answers: string[] }
const PRICES: Record<string, { in: number; out: number }> = JSON.parse(read(here + "models.json")).prices;

async function runCell(model: string, ask: Ask, shape: Shape, task: Task, run: number, tries: number): Promise<Cell> {
  const p = prompt(shape, task), messages: { role: "user" | "assistant"; content: string }[] = [{ role: "user", content: p.user }];
  const cell: Cell = { model, shape, task: task.id, run, pass: false, tries: 0, firstTry: false, input: 0, output: 0, answerChars: 0, fails: [], answers: [] };
  for (let t = 1; t <= tries; t++) {
    let turn: Turn;
    try { turn = await ask(p.system, messages); } catch (e) { cell.fails = [`request failed: ${(e as Error).message}`]; break; }
    cell.tries = t; cell.input += turn.input; cell.output += turn.output; cell.answers.push(turn.text); cell.answerChars = unfence(turn.text).length;
    if (turn.cost !== undefined) cell.cost = (cell.cost ?? 0) + turn.cost;
    if (turn.estimated) cell.estimated = true;
    if (turn.stop === "refusal") { cell.fails = ["the model declined"]; break; }
    const g = grade(shape, task, turn.text);
    cell.fails = g.fails;
    if (g.pass) { cell.pass = true; cell.firstTry = t === 1; break; }
    messages.push({ role: "assistant", content: turn.text }, { role: "user", content: `${g.stage === "install" ? "That was not accepted" : "That was installed, but it does not behave as asked"}:\n${g.fails.slice(0, 12).map((f) => `- ${f}`).join("\n")}\n\nAnswer again with the complete corrected ${task.type === "explain" ? "JSON" : "definition"} only.` });
  }
  const price = PRICES[model.split(":").slice(1).join(":")];
  if (cell.cost === undefined && price) cell.cost = (cell.input * price.in + cell.output * price.out) / 1e6;
  return cell;
}

function summarize(cells: Cell[]): string {
  const lines: string[] = [], pad = (s: string | number, n: number) => String(s).padEnd(n);
  const usd = (n?: number) => n === undefined ? "-" : n < 0.01 ? `$${n.toFixed(5)}` : `$${n.toFixed(3)}`;
  for (const model of [...new Set(cells.map((c) => c.model))]) {
    lines.push(`\n${model}`);
    lines.push(`  ${pad("shape", 13)}${pad("passed", 9)}${pad("first try", 11)}${pad("tokens in", 11)}${pad("tokens out", 12)}${pad("answer chars", 14)}cost per passing task`);
    for (const shape of SHAPES) {
      const c = cells.filter((x) => x.model === model && x.shape === shape); if (!c.length) continue;
      const passed = c.filter((x) => x.pass), sum = (f: (x: Cell) => number) => c.reduce((s, x) => s + f(x), 0), est = c.some((x) => x.estimated) ? "~" : "";
      const cost = c.every((x) => x.cost !== undefined) ? sum((x) => x.cost!) : undefined;
      lines.push(`  ${pad(shape, 13)}${pad(`${passed.length}/${c.length}`, 9)}${pad(`${c.filter((x) => x.firstTry).length}/${c.length}`, 11)}${pad(est + sum((x) => x.input), 11)}${pad(est + sum((x) => x.output), 12)}${pad(sum((x) => x.answerChars), 14)}${passed.length && cost !== undefined ? usd(cost / passed.length) : "-"}`);
    }
    const failed = cells.filter((x) => x.model === model && !x.pass);
    for (const f of failed) lines.push(`  failed ${f.shape}/${f.task} after ${f.tries} ${f.tries === 1 ? "try" : "tries"}: ${f.fails[0] ?? ""}`);
  }
  return lines.join("\n");
}

if (import.meta.main) {
  const shapes = (opt("--shapes")?.split(",") ?? SHAPES) as Shape[], tasks = TASKS.filter((t) => !opt("--tasks") || opt("--tasks")!.split(",").includes(t.id));
  if (args.includes("--selftest")) {
    let bad = 0;
    for (const shape of shapes) for (const task of tasks) {
      const g = grade(shape, task, reference(shape, task.id)), p = prompt(shape, task);
      console.log(`${g.pass ? "ok  " : "FAIL"} ${shape.padEnd(12)} ${task.id.padEnd(16)} prompt ~${estimate(p.system + p.user)} tokens, answer ${reference(shape, task.id).length} chars`);
      if (!g.pass) { bad++; for (const f of g.fails) console.log(`       ${f}`); }
    }
    // an empty or wrong answer must fail, or the checker proves nothing
    for (const shape of shapes) for (const task of tasks) if (grade(shape, task, task.type === "explain" ? "{}" : shape === "declarative" ? `{"name":"X"}` : shape === "hooks" ? `defineKind("X", {})` : "class X extends Markup {}").pass) { bad++; console.log(`FAIL ${shape} ${task.id}: an empty definition passed`); }
    Deno.exit(bad ? 1 : 0);
  }
  if (opt("--prompts")) {
    const dir = opt("--prompts")!; await Deno.mkdir(dir, { recursive: true });
    for (const shape of shapes) for (const task of tasks) { const p = prompt(shape, task); await Deno.writeTextFile(`${dir}/${shape}.${task.id}.prompt.md`, `${p.system}\n\n---\n\n${p.user}\n`); }
    console.log(`wrote ${shapes.length * tasks.length} prompts to ${dir}`); Deno.exit(0);
  }
  const cells: Cell[] = [];
  if (opt("--answers")) {
    const dir = opt("--answers")!, label = opt("--label") ?? dir.split("/").filter(Boolean).pop()!;
    for (const shape of shapes) for (const task of tasks) {
      let text: string; try { text = read(`${dir}/${shape}.${task.id}.txt`); } catch { continue; }
      const p = prompt(shape, task);
      cells.push(await runCell(label, () => Promise.resolve({ text, input: estimate(p.system + p.user), output: estimate(text), estimated: true }), shape, task, 1, 1));
    }
  } else {
    const models = opts("--model"); if (!models.length) { console.error("Give --selftest, --prompts DIR, --answers DIR or --model provider:name. See the top of this file."); Deno.exit(2); }
    const tries = Number(opt("--tries") ?? 3), repeat = Number(opt("--repeat") ?? 1);
    for (const m of models) {
      const ask = await provider(m);
      for (let run = 1; run <= repeat; run++) for (const shape of shapes) for (const task of tasks) {
        const c = await runCell(m, ask, shape, task, run, tries); cells.push(c);
        console.error(`${m} ${shape}/${task.id}: ${c.pass ? `passed in ${c.tries}` : `failed (${c.fails[0] ?? ""})`}`);
      }
    }
  }
  await Deno.mkdir(here + "results", { recursive: true });
  const label = (opt("--label") ?? (opt("--answers") ? opt("--answers")!.split("/").filter(Boolean).pop()! : opts("--model").join("+"))).replace(/[^\w.+-]+/g, "_");
  await Deno.writeTextFile(`${here}results/${label}.json`, JSON.stringify({ when: new Date().toISOString(), cells }, null, 1));
  console.log(summarize(cells));
}
