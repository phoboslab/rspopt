#!/usr/bin/env node
/** Standalone assembly frontend for the RSPL RSP optimizer. @license Apache-2.0 */
import fs from "node:fs";
import {
  parseAssembly,
  selectRange,
  selectFileRegions,
  formatAssembly,
  formatFileListing,
  formatOptimizedFile,
} from "./lib/asmFrontend.js";
import {evalFunctionCost} from "./lib/optimizer/eval/evalCost.js";
import {asmOptimize} from "./lib/optimizer/asmOptimizer.js";

function usage(error) {
  if (error) console.error(`rspopt: ${error}\n`);
  console.error(`Usage:
  node rspopt/rspopt.mjs eval FILE [--from LABEL] [--to LABEL] [--listing] [--markers]
  node rspopt/rspopt.mjs optimize FILE --from LABEL [--to LABEL] [--time MS] [--output FILE]
  node rspopt/rspopt.mjs optimize FILE --all [--time MS] [--output FILE]

The parser resolves simple register #defines and common branch pseudos. Memory
operations retain their original relative order. Without --from/--to, eval
annotates every independently analyzable instruction region in the file.
Evaluation is linear; branch paths and loop iteration counts are not inferred.`);
  process.exit(error ? 1 : 0);
}

function argumentsOf(argv) {
  const result = {positionals: []};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith("--")) result.positionals.push(arg);
    else if (arg === "--listing" || arg === "--markers" || arg === "--all") result[arg.slice(2)] = true;
    else {
      const key = arg.slice(2);
      if (i + 1 === argv.length || argv[i + 1].startsWith("--")) usage(`missing value for ${arg}`);
      result[key] = argv[++i];
    }
  }
  return result;
}

const options = argumentsOf(process.argv.slice(2));
const [command, filename] = options.positionals;
if (!command || !filename || !["eval", "optimize"].includes(command)) usage();
if (options.positionals.length !== 2) usage("too many positional arguments");
if (options.all && (options.from || options.to)) usage("--all cannot be combined with --from or --to");

function instructionCount(func) {
  return func.asm.filter(line => line.type === 0).length;
}

function regionDescription(region) {
  const count = instructionCount(region);
  const location = region.startLine === region.endLine
    ? `line ${region.startLine}`
    : `lines ${region.startLine}-${region.endLine}`;
  return `${region.label ?? "<unlabeled>"} (${location}, ${count} instruction${count === 1 ? "" : "s"})`;
}

function regionSkipReason(region) {
  if (region.error) return `unsupported syntax: ${region.error.message}`;
  if (region.callBarrier) {
    const call = region.asm.find(line => ["jal", "jalr", "bgezal", "bltzal"].includes(line.op));
    const source = call.debug.sourceText.trim()
      .replace(/\s+#.*$/, "")
      .replace(/\s+\/\/.*$/, "");
    return `call barrier (${source} plus its delay slot)`;
  }
  const count = instructionCount(region);
  if (count < 3) return `too short to reorder (${count} instruction${count === 1 ? "" : "s"})`;
  return null;
}

function evaluateRegions(regions) {
  let cycles = 0;
  let instructions = 0;
  for (const region of regions) {
    if (region.error) continue;
    region.cost = evalFunctionCost(region);
    cycles += region.cost;
    instructions += instructionCount(region);
  }
  return {cycles, instructions};
}

async function optimizeRegion(region, time, quiet = false) {
  const log = console.log;
  console.log = quiet ? () => {} : console.error;
  try {
    await asmOptimize(region, undefined, {reorder: true, optimizeTime: time});
  } finally {
    console.log = log;
  }
}

try {
  const source = fs.readFileSync(filename, "utf8");
  // Delay dependency analysis until after range selection. Large overlays can
  // contain macros outside the selected block that this lightweight frontend
  // deliberately does not expand.
  const parsed = parseAssembly(source, filename, false);
  const wholeFile = options.all || (!options.from && !options.to);

  if (command === "eval") {
    if (options.all) throw new Error("--all is only needed for optimize; whole-file eval is the default");
    if (wholeFile) {
      const regions = selectFileRegions(parsed, true);
      const valid = regions.filter(region => !region.error);
      const skipped = regions.length - valid.length;
      const total = evaluateRegions(valid);
      const skippedText = skipped ? `, ${skipped} skipped region${skipped === 1 ? "" : "s"}` : "";
      console.log(`${filename}: ${total.cycles} estimated region cycles (${total.instructions} instructions in ${valid.length} regions${skippedText})`);
      if (options.listing || options.markers) {
        console.log(formatFileListing(parsed, valid, options.markers));
      }
    } else {
      const selected = selectRange(parsed, options.from, options.to);
      if (!instructionCount(selected)) throw new Error("selected range contains no instructions");
      const before = evalFunctionCost(selected);
      console.log(`${selected.name}: ${before} estimated cycles (${instructionCount(selected)} instructions)`);
      if (options.listing || options.markers) {
        console.log(formatAssembly(selected, true, options.markers));
      }
    }
  } else {
    if (wholeFile && !options.all) {
      throw new Error("whole-file optimize requires --all");
    }
    const time = Number(options.time ?? 1000);
    if (!Number.isFinite(time) || time < 0) throw new Error("--time must be a non-negative number of milliseconds");
    if (wholeFile) {
      const regions = selectFileRegions(parsed, true);
      const valid = regions.filter(region => !region.error);
      const candidates = regions.filter(region => !regionSkipReason(region));
      const skipped = regions.length - candidates.length;
      const before = evaluateRegions(valid);
      const timePerRegion = candidates.length ? time / candidates.length : 0;
      let improved = 0;
      let afterCycles = before.cycles;
      for (const region of regions) {
        const skipReason = regionSkipReason(region);
        if (skipReason) {
          console.error(`SKIPPED  ${regionDescription(region)}: ${skipReason}`);
          continue;
        }
        const regionBefore = region.cost;
        await optimizeRegion(region, timePerRegion, true);
        const regionAfter = evalFunctionCost(region);
        if (regionAfter < regionBefore) {
          region.optimized = true;
          afterCycles += regionAfter - regionBefore;
          improved++;
          console.error(`IMPROVED ${regionDescription(region)}: ${regionBefore} -> ${regionAfter} cycles`);
        } else {
          console.error(`TRIED    ${regionDescription(region)}: ${regionBefore} cycles, no improvement`);
        }
      }
      const output = formatOptimizedFile(parsed, candidates);
      if (options.output) fs.writeFileSync(options.output, output);
      else process.stdout.write(output);
      console.error(`${filename}: ${before.cycles} -> ${afterCycles} estimated region cycles; ${improved}/${candidates.length} regions improved, ${skipped} skipped`);
    } else {
      const selected = selectRange(parsed, options.from, options.to);
      if (!instructionCount(selected)) throw new Error("selected range contains no instructions");
      const before = evalFunctionCost(selected);
      await optimizeRegion(selected, time);
      const after = evalFunctionCost(selected);
      const output = formatAssembly(selected) + "\n";
      if (options.output) fs.writeFileSync(options.output, output);
      else process.stdout.write(output);
      console.error(`${selected.name}: ${before} -> ${after} estimated cycles`);
    }
  }
} catch (error) {
  console.error(`rspopt: ${error.message}`);
  process.exitCode = 1;
}
