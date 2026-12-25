// A caliper is a two-point line measured in patient space. Kept as its own small module because
// reading apps (PCCT-Reader) import it by this name; the arithmetic is the markups line length.
import type { Vec3 } from "../../render/mat4.ts";
import { distance } from "../markups/measurements.ts";

/** Length in mm of the line between two RAS points. */
export function lineLengthMm(p1: Vec3, p2: Vec3): number { return distance(p1, p2); }
