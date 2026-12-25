// One interface over the three API shapes under test, so every task has a single checker.
export interface Adapter {
  /** Install a model's answer. Returns the errors that should be shown back to it. */
  install(answer: string): string[];
  create(kind: string, fields?: Record<string, unknown>): string;
  /** Run a command; throws what the command throws. */
  cmd(id: string, name: string, args?: Record<string, unknown>): void;
  set(id: string, field: string, value: unknown): void;
  /** A field or a computed value. */
  get(id: string, name: string): unknown;
  /** The stored node. */
  raw(id: string): Record<string, unknown>;
}
export type Shape = "classes" | "hooks" | "declarative";
export const SHAPES: Shape[] = ["classes", "hooks", "declarative"];
/** Strip a Markdown code fence if the model wrapped its answer in one. */
export const unfence = (s: string) => { const m = s.match(/```[a-zA-Z]*\n([\s\S]*?)```/); return (m ? m[1] : s).trim(); };
