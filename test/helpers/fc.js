"use strict";

// Shared fast-check setup for the bug-regression property tests (test/*.property.test.js).
// Every property is bounded: a fixed number of runs, a wall-clock cap per property, and generators
// with explicit max sizes, so a regression fails fast instead of hanging or buffering without limit.
//   FC_SEED=<n>  replay a failing run (fast-check prints the seed and counterexample path)
//   FC_RUNS=<n>  override the default number of runs (e.g. a longer local soak)
const fc = require("fast-check");

const env = (name) => (process.env[name] && Number.isFinite(Number(process.env[name])) ? Number(process.env[name]) : undefined);

fc.configureGlobal({
  numRuns: env("FC_RUNS") ?? 100,
  seed: env("FC_SEED"),
  interruptAfterTimeLimit: 20_000, // per property (runs + shrinking), ms
  markInterruptAsFailure: true,
});

// For heavy harnesses (jsdom windows, vm contexts, async interleavings) pass fewer runs explicitly.
const runs = (n) => ({ numRuns: Math.min(env("FC_RUNS") ?? n, n * 10) });

module.exports = { fc, runs };
