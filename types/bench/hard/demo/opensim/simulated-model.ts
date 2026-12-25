/// <reference path="../../../../prelude.d.ts" />

/** A musculoskeletal model with the state a dynamic simulation adds: how active each muscle is.
 *  Defined in the page on top of the benchmark's MusculoskeletalModel, to hold simulation output. */
class SimulatedModel extends MusculoskeletalModel {
  /** Muscle name to activation, 0 (rest) to 1 (fully active). */
  activations: Record<string, number> = {};
  /** Draw each muscle from blue (rest) to red (active). */
  colorByActivation: boolean = true;

  /** Set the activation of several muscles at once: one op per simulation frame. */
  setActivations(values: Record<string, number>): void {
    for (const name of Object.keys(values)) {
      const a = values[name];
      if (Number.isFinite(a)) this.activations[name] = Math.min(1, Math.max(0, a));
    }
  }

  /** The most active muscles right now, most active first. */
  mostActive(count?: Int): string[] {
    return Object.keys(this.activations).sort((a, b) => this.activations[b] - this.activations[a]).slice(0, count === undefined ? 5 : count);
  }
}
