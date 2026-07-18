/**
 * GNU/armips-style RSP assembly frontend for the RSPL optimizer.
 * @license Apache-2.0
 */
import fs from "node:fs";
import path from "node:path";
import {asm, asmInline, asmLabel, asmNOP, ASM_TYPE} from "./intsructions/asmWriter.js";
import {asmInitDeps} from "./optimizer/asmScanDeps.js";

const GPRS = [
  "zero", "at", "v0", "v1", "a0", "a1", "a2", "a3",
  "t0", "t1", "t2", "t3", "t4", "t5", "t6", "t7",
  "s0", "s1", "s2", "s3", "s4", "s5", "s6", "s7",
  "t8", "t9", "k0", "k1", "gp", "sp", "fp", "ra",
];
const GPR_SET = new Set(GPRS);
const GPR_ALIASES = new Map([
  ["s8", "fp"],
]);
const CONTROL_REGS = new Map([
  ["COP2_CTRL_VCO", "$vco"], ["COP2_CTRL_VCC", "$vcc"], ["COP2_CTRL_VCE", "$vce"],
]);
const MEMORY_OPS = new Set([
  "lw", "lh", "lhu", "lb", "lbu", "sw", "sh", "sb",
  "lbv", "lsv", "llv", "ldv", "lqv", "lpv", "luv", "lhv", "lfv", "ltv", "lrv",
  "sbv", "ssv", "slv", "sdv", "sqv", "spv", "suv", "shv", "sfv", "stv", "swv", "srv",
]);
const BARRIER_MACROS = new Set([
  "jal_and_j",
]);
const CALL_OPS = new Set([
  "jal", "jalr", "bgezal", "bltzal",
]);
const BUILTIN_DEFINES = new Map([
  // Defined by libdragon's rsp.inc, which this lightweight frontend does not
  // run through the C preprocessor.
  ["ra2", "sp"],
]);

function splitArgs(text) {
  const args = [];
  let start = 0;
  let depth = 0;
  for (let i = 0; i <= text.length; i++) {
    const c = text[i];
    if (c === "(") depth++;
    else if (c === ")") depth--;
    else if ((c === "," && depth === 0) || i === text.length) {
      const arg = text.slice(start, i).trim();
      if (arg) args.push(arg);
      start = i + 1;
    }
  }
  return args;
}

function scalarRegister(name) {
  const explicit = name.startsWith("$");
  let bare = explicit ? name.slice(1) : name;
  if (explicit && /^\d+$/.test(bare) && Number(bare) < GPRS.length) return `$${GPRS[Number(bare)]}`;
  bare = GPR_ALIASES.get(bare) ?? bare;
  if (GPR_SET.has(bare)) return `$${bare}`;
  return null;
}

function canonicalRegister(token, defines) {
  let value = token;
  const seen = new Set();
  while (defines.has(value) && !seen.has(value)) {
    seen.add(value);
    value = defines.get(value);
  }
  const lane = value.match(/^([^.]+)(\.[A-Za-z0-9]+)$/);
  if (lane) {
    let base = lane[1];
    while (defines.has(base) && !seen.has(base)) {
      seen.add(base);
      base = defines.get(base);
    }
    value = `${base}${lane[2]}`;
  }
  if (CONTROL_REGS.has(value)) return CONTROL_REGS.get(value);

  const vector = value.match(/^\$v(\d{1,2})(\.[A-Za-z0-9]+)?$/);
  if (vector) return `$v${vector[1].padStart(2, "0")}${vector[2] ?? ""}`;
  const scalarLane = value.match(/^(\$?\d+|\$?[a-z][a-z0-9]*)(\.[A-Za-z0-9]+)$/);
  if (scalarLane) {
    const reg = scalarRegister(scalarLane[1]);
    if (reg) return reg + scalarLane[2];
  }
  return scalarRegister(value) ?? value;
}

function normalizeArg(arg, defines) {
  let out = arg.trim();
  if (defines.has(out)) out = defines.get(out);
  const mem = out.match(/^(.*)\(([^()]+)\)$/);
  if (mem) return `${mem[1]}(${canonicalRegister(mem[2].trim(), defines)})`;
  return canonicalRegister(out, defines);
}

function expandPseudo(op, args) {
  if (op === "b") return ["beq", ["$zero", "$zero", args[0]]];
  if (op === "bal") return ["bgezal", ["$zero", args[0]]];
  if (op === "beqz") return ["beq", [args[0], "$zero", args[1]]];
  if (op === "bnez") return ["bne", [args[0], "$zero", args[1]]];
  if (op === "move") return ["or", [args[0], "$zero", args[1]]];
  return [op, args];
}

function splitComment(line) {
  const hash = line.indexOf("#");
  const slash = line.indexOf("//");
  let index = -1;
  if (hash >= 0) index = hash;
  if (slash >= 0 && (index < 0 || slash < index)) index = slash;
  if (index < 0) return {code: line.trim(), comment: ""};
  return {code: line.slice(0, index).trim(), comment: line.slice(index).trim()};
}

function setSourceInfo(item, index, original, leadingTrivia, inlineComment = "") {
  item.debug.sourceLine = index + 1;
  item.debug.sourceText = original;
  item.debug.leadingTrivia = leadingTrivia.splice(0);
  item.debug.inlineComment = inlineComment;
}

function resolveInclude(include, includingFile) {
  const candidates = [];
  if (includingFile && !includingFile.startsWith("<")) {
    candidates.push(path.resolve(path.dirname(includingFile), include));
  }
  candidates.push(path.resolve("include", include), path.resolve(include));
  return candidates.find(candidate => fs.existsSync(candidate));
}

/**
 * Load object-like register aliases from assembly includes. Instructions and
 * function-like/data macros remain unexpanded and continue to act as barriers.
 */
function loadIncludeDefines(filename, defines, visited) {
  const resolved = path.resolve(filename);
  if (visited.has(resolved)) return;
  visited.add(resolved);

  const source = fs.readFileSync(resolved, "utf8");
  for (const line of source.split(/\r?\n/)) {
    const trimmed = line.trim();
    const include = trimmed.match(/^#\s*include\s*[<"]([^>"]+)[>"]/);
    if (include) {
      const nested = resolveInclude(include[1], resolved);
      if (nested) loadIncludeDefines(nested, defines, visited);
      continue;
    }
    const undef = trimmed.match(/^#\s*undef\s+(\w+)/);
    if (undef) {
      defines.delete(undef[1]);
      continue;
    }
    const def = trimmed.match(/^#\s*define\s+(\w+)\s+([^\s/\\]+)/);
    if (def) defines.set(def[1], def[2]);
  }
}

/** Parse assembly without invoking a preprocessor. Simple register #defines are resolved. */
export function parseAssembly(source, filename = "<input>", initializeDependencies = true) {
  const defines = new Map(BUILTIN_DEFINES);
  const visitedIncludes = new Set();
  const lines = [];
  const sourceLines = source.split(/\r?\n/);
  const sourceBarriers = new Set();
  const leadingTrivia = [];

  for (let index = 0; index < sourceLines.length; index++) {
    const original = sourceLines[index];
    const trimmed = original.trim();
    const undef = trimmed.match(/^#\s*undef\s+(\w+)/);
    if (undef) {
      defines.delete(undef[1]);
      sourceBarriers.add(index + 1);
      leadingTrivia.length = 0;
      continue;
    }
    const def = trimmed.match(/^#\s*define\s+(\w+)\s+([^\s/]+)/);
    if (def) {
      defines.set(def[1], def[2]);
      sourceBarriers.add(index + 1);
      leadingTrivia.length = 0;
      continue;
    }
    const include = trimmed.match(/^#\s*include\s*[<"]([^>"]+)[>"]/);
    if (include) {
      const includedFile = resolveInclude(include[1], filename);
      if (includedFile) loadIncludeDefines(includedFile, defines, visitedIncludes);
      sourceBarriers.add(index + 1);
      leadingTrivia.length = 0;
      continue;
    }
    if (/^#\s*(?:if|ifdef|ifndef|elif|else|endif|pragma|error|warning|line)\b/.test(trimmed)) {
      sourceBarriers.add(index + 1);
      leadingTrivia.length = 0;
      continue;
    }
    if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("#")) {
      leadingTrivia.push(original);
      continue;
    }

    const {code, comment} = splitComment(original);
    if (!code) continue;
    // libdragon sources sometimes use semicolons to explicitly place an SU
    // and VU instruction on one source line. Preserve these as barriers until
    // the frontend has a dedicated parser for paired statements.
    if (code.includes(";")) {
      const item = asmInline(code);
      setSourceInfo(item, index, original, leadingTrivia, comment);
      lines.push(item);
      continue;
    }
    const label = code.match(/^([.$A-Za-z_][\w.$]*):\s*(.*)$/);
    if (label) {
      const item = asmLabel(label[1]);
      setSourceInfo(item, index, original, leadingTrivia, comment);
      lines.push(item);
      if (!label[2]) continue;
      // Data declarations after a label are deliberately treated as a barrier.
      const inline = asmInline(label[2]);
      setSourceInfo(inline, index, original, leadingTrivia);
      lines.push(inline);
      continue;
    }
    const firstToken = code.match(/^(\S+)/)?.[1];
    if (code.startsWith(".") || BARRIER_MACROS.has(firstToken)
      || /^[A-Z_][A-Za-z0-9_]*(?:\s|$)/.test(code)) {
      const item = asmInline(code);
      setSourceInfo(item, index, original, leadingTrivia, comment);
      lines.push(item);
      continue;
    }

    const match = code.match(/^(\S+)(?:\s+(.*))?$/);
    let op = match[1].toLowerCase();
    let args = splitArgs(match[2] ?? "").map(arg => normalizeArg(arg, defines));
    [op, args] = expandPseudo(op, args);
    const item = op === "nop" ? asmNOP() : asm(op, args);
    setSourceInfo(item, index, original, leadingTrivia, comment);
    if (MEMORY_OPS.has(op)) item.annotations.push({name: "Barrier", value: "memory"});
    lines.push(item);
  }

  const func = {name: filename, asm: lines, source, sourceLines, sourceBarriers};
  if (initializeDependencies) asmInitDeps(func);
  return func;
}

export function selectRange(func, from, to) {
  let begin = 0;
  let end = func.asm.length;
  if (from) {
    const label = func.asm.findIndex(line => line.type === ASM_TYPE.LABEL && line.label === from);
    if (label < 0) throw new Error(`Label not found: ${from}`);
    begin = label + 1;
  }
  if (to) {
    const label = func.asm.findIndex((line, index) => index >= begin && line.type === ASM_TYPE.LABEL && line.label === to);
    if (label < 0) throw new Error(`Label not found after range start: ${to}`);
    end = label;
  }
  const selected = {...func, name: from ?? func.name, asm: func.asm.slice(begin, end), range: {begin, end}};
  asmInitDeps(selected);
  return selected;
}

/** Split a parsed file into independently evaluable instruction regions. */
export function selectFileRegions(func, skipInvalid = false) {
  const regions = [];
  const hasSourceBarrierBetween = (left, right) => {
    const leftLine = func.asm[left].debug.sourceLine;
    const rightLine = func.asm[right].debug.sourceLine;
    for (const line of func.sourceBarriers ?? []) {
      if (line > leftLine && line < rightLine) return true;
    }
    return false;
  };
  const addRegion = (begin, end, callBarrier = false) => {
    const region = {
      ...func,
      name: `${func.name}:${regions.length + 1}`,
      asm: func.asm.slice(begin, end),
      range: {begin, end},
      callBarrier,
    };
    for (let index = begin - 1; index >= 0; index--) {
      if (func.asm[index].type === ASM_TYPE.LABEL) {
        region.label = func.asm[index].label;
        break;
      }
    }
    region.startLine = region.asm[0].debug.sourceLine;
    region.endLine = region.asm.at(-1).debug.sourceLine;
    region.sourceRange = {
      begin: Math.min(...region.asm.map(line =>
        line.debug.sourceLine - 1 - (line.debug.leadingTrivia?.length ?? 0)
      )),
      end: Math.max(...region.asm.map(line => line.debug.sourceLine)),
    };
    try {
      asmInitDeps(region);
    } catch (error) {
      if (!skipInvalid) throw error;
      region.error = error;
    }
    regions.push(region);
  };

  let begin = 0;
  while (begin < func.asm.length) {
    while (begin < func.asm.length && func.asm[begin].type !== ASM_TYPE.OP) begin++;
    if (begin === func.asm.length) break;
    let end = begin + 1;
    while (end < func.asm.length
      && func.asm[end].type === ASM_TYPE.OP
      && !hasSourceBarrierBetween(end - 1, end)) end++;

    // A call's register clobbers are unknown, but this need not prevent
    // scheduling the independent code on either side. Keep the call and its
    // architectural delay slot together as a small, non-optimizable region.
    let cursor = begin;
    for (let index = begin; index < end; index++) {
      if (!CALL_OPS.has(func.asm[index].op)) continue;
      if (cursor < index) addRegion(cursor, index);
      const callEnd = Math.min(index + 2, end);
      addRegion(index, callEnd, true);
      cursor = callEnd;
      index = callEnd - 1;
    }
    if (cursor < end) addRegion(cursor, end);
    begin = end;
  }
  return regions;
}

function formatInstructionCore(line) {
  let text;
  if (line.type === ASM_TYPE.LABEL) text = `${line.label}:`;
  else if (line.type === ASM_TYPE.INLINE) text = line.op;
  else text = `  ${line.op.padEnd(7)}${line.args.join(", ")}`.trimEnd();
  return line.debug.inlineComment ? `${text}  ${line.debug.inlineComment}` : text;
}

export function formatInstruction(line) {
  return [...line.debug.leadingTrivia ?? [], formatInstructionCore(line)].join("\n");
}

export function formatAssembly(func, withCycles = false, withCycleMarkers = false) {
  let previousCycle = null;
  return func.asm.flatMap(line => {
    const trivia = line.debug.leadingTrivia ?? [];
    const text = formatInstructionCore(line);
    if (!withCycles || line.type !== ASM_TYPE.OP) return [...trivia, text];
    const currentCycle = line.debug.cycle;
    let cycle;
    if (withCycleMarkers && currentCycle != null) {
      if (currentCycle === previousCycle) {
        cycle = "^";
      } else {
        const stalls = previousCycle == null ? 0 : Math.max(0, currentCycle - previousCycle - 1);
        cycle = `${"*".repeat(stalls)}${currentCycle}`;
      }
      previousCycle = currentCycle;
    } else {
      cycle = String(currentCycle ?? "-");
    }
    cycle = cycle.padStart(4);
    const stall = !withCycleMarkers && line.debug.stall ? ` +${line.debug.stall} stall` : "";
    return [...trivia, `${cycle}  ${text}${stall}`];
  }).join("\n");
}

/** Format a whole source file with evaluated cycles while preserving its text. */
export function formatFileListing(func, regions, withCycleMarkers = false) {
  const annotations = new Map();
  for (const region of regions) {
    let previousCycle = null;
    for (const line of region.asm) {
      const currentCycle = line.debug.cycle;
      let cycle;
      if (withCycleMarkers) {
        if (currentCycle === previousCycle) {
          cycle = "^";
        } else {
          const stalls = previousCycle == null ? 0 : Math.max(0, currentCycle - previousCycle - 1);
          cycle = `${"*".repeat(stalls)}${currentCycle}`;
        }
      } else {
        cycle = String(currentCycle);
      }
      previousCycle = currentCycle;
      const stall = !withCycleMarkers && line.debug.stall ? ` +${line.debug.stall} stall` : "";
      annotations.set(line.debug.sourceLine, `${cycle.padStart(4)}${stall.padEnd(10)}`);
    }
  }
  return func.sourceLines.map((line, index) =>
    `${annotations.get(index + 1) ?? "              "}${line}`
  ).join("\n");
}

/** Replace optimized regions in the original source while preserving barriers. */
export function formatOptimizedFile(func, regions) {
  const replacements = [];
  for (const region of regions) {
    if (!region.optimized) continue;
    replacements.push({
      begin: region.sourceRange.begin,
      end: region.sourceRange.end,
      text: region.asm.flatMap(line => [
        ...line.debug.leadingTrivia ?? [],
        line.debug.sourceText ?? formatInstructionCore(line),
      ]).join("\n"),
    });
  }

  const lines = [...func.sourceLines];
  for (const replacement of replacements.sort((a, b) => b.begin - a.begin)) {
    lines.splice(replacement.begin, replacement.end - replacement.begin, replacement.text);
  }
  return lines.join("\n");
}
