// The SlicerLive runtime bundle's entry point: `import { sl } from "./slicerlive.js"`.
// Also sets `globalThis.sl`, so a plain <script type="module" src="slicerlive.js"> is enough.
export { sl } from "./sl.ts";
export { SlError } from "./errors.ts";
export type * from "./sl.d.ts";
