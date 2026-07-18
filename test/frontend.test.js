import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  formatAssembly,
  formatFileListing,
  formatOptimizedFile,
  parseAssembly,
  selectFileRegions,
  selectRange,
} from "../lib/asmFrontend.js";
import {evalFunctionCost} from "../lib/optimizer/eval/evalCost.js";
import {asmGetReorderIndices} from "../lib/optimizer/asmScanDeps.js";

test("parses register defines, numeric registers, memory operands and pseudos", () => {
  const func = selectRange(parseAssembly(`
#define input_ptr $24
loop:
  lqv $v1, 0, 0, input_ptr
  addiu input_ptr, input_ptr, 16
  bnez input_ptr, loop
  nop
end:
`), "loop", "end");
  assert.deepEqual(func.asm[0].args, ["$v01", "0", "0", "$t8"]);
  assert.deepEqual(func.asm[1].args, ["$t8", "$t8", "16"]);
  assert.deepEqual(func.asm[2].op, "bne");
  assert.deepEqual(func.asm[2].args, ["$t8", "$zero", "loop"]);
});

test("canonicalizes the MIPS s8 alias to fp", () => {
  const func = parseAssembly(`
#define output_ptr s8
  addiu output_ptr, output_ptr, 16
  sw $s8, 0(s8)
  `);
  assert.deepEqual(func.asm[0].args, ["$fp", "$fp", "16"]);
  assert.deepEqual(func.asm[1].args, ["$fp", "0($fp)"]);
  assert.doesNotThrow(() => evalFunctionCost(func));
});

test("provides libdragon register aliases while allowing local overrides", () => {
  const builtin = parseAssembly(`move ra2, ra`);
  assert.deepEqual(builtin.asm[0].args, ["$sp", "$zero", "$ra"]);

  const overridden = parseAssembly(`
#define ra2 $a3
  move ra2, ra
  `);
  assert.deepEqual(overridden.asm[0].args, ["$a3", "$zero", "$ra"]);
});

test("loads register aliases recursively from assembly includes", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "rspopt-"));
  try {
    fs.writeFileSync(path.join(directory, "nested.inc"), "#define basevec $v27\n");
    fs.writeFileSync(path.join(directory, "aliases.inc"), `
#include "nested.inc"
#define twiddle basevec
`);
    const filename = path.join(directory, "input.S");
    const func = parseAssembly(`
#include "aliases.inc"
  vor twiddle, twiddle, twiddle.e1
`, filename);
    assert.deepEqual(func.asm[0].args, ["$v27", "$v27", "$v27.e1"]);
  } finally {
    fs.rmSync(directory, {recursive: true, force: true});
  }
});

test("expands bal without treating its target label as a register", () => {
  const func = parseAssembly(`
  bal DMAIn
  nop
`);
  assert.equal(func.asm[0].op, "bgezal");
  assert.deepEqual(func.asm[0].args, ["$zero", "DMAIn"]);
  assert.doesNotThrow(() => evalFunctionCost(func));
});

test("resolves vector aliases with lane suffixes and honors undef", () => {
  const func = parseAssembly(`
#define v_glvol $v01
  mtc2 t0, v_glvol.e0
#undef v_glvol
#define v_glvol $v02
  vor v_glvol, v_glvol, v_glvol.e1
  `);
  assert.deepEqual(func.asm[0].args, ["$t0", "$v01.e0"]);
  assert.deepEqual(func.asm[1].args, ["$v02", "$v02", "$v02.e1"]);
});

test("accepts lane-qualified ltv and stv base registers", () => {
  const func = parseAssembly(`
  ltv $v08.e0, 0, $t0
  stv $v16.e2, 2, $t1
  `);
  assert.doesNotThrow(() => evalFunctionCost(func));
});

test("does not treat direct jump and call labels as registers", () => {
  const func = parseAssembly(`
  jal DMAWaitIdle
  nop
  j RSPQ_Loop
  nop
  `);
  assert.doesNotThrow(() => evalFunctionCost(func));
});

test("treats lowercase call macros as scheduling barriers", () => {
  const func = parseAssembly(`
  jal_and_j DMAWaitIdle, RSPQ_Loop
  `);
  assert.equal(func.asm[0].type, 3);
  assert.doesNotThrow(() => evalFunctionCost(func));
});

test("range selection ignores unsupported syntax outside the selected block", () => {
  const parsed = parseAssembly(`
target:
  addiu t0, t0, 1
end:
  made_up_op unknown_register
  `, "<input>", false);
  assert.doesNotThrow(() => selectRange(parsed, "target", "end"));
});

test("does not delay a ready SU op by pairing it with a stalled VU op", () => {
  const func = parseAssembly(`
    lqv $v18, 0, 0, $t8
    lqv $v17, 0, 0, $t7
    vor $v16, $v00, $v18.q0
  `);
  assert.equal(evalFunctionCost(func), 6);
  assert.deepEqual(func.asm.map(line => line.debug.cycle), [1, 2, 5]);
});

test("keeps memory operations ordered during optimization", () => {
  const func = parseAssembly(`
    lqv $v01, 0, 0, $t0
    addiu $t2, $t2, 16
    sqv $v02, 0, 0, $t1
  `);
  assert.deepEqual(asmGetReorderIndices(func.asm, 0), [0, 1]);
});

test("leading and inline comments remain attached to their instruction", () => {
  const func = parseAssembly(`
    # Load the next vector.
    lqv $v01, 0, 0, $t0  # input

    # Advance after the load.
    addiu $t0, $t0, 16
  `);
  func.asm.reverse();
  assert.equal(formatAssembly(func), `
    # Advance after the load.
  addiu  $t0, $t0, 16

    # Load the next vector.
  lqv    $v01, 0, 0, $t0  # input`);
});

test("cycle markers show stalls and SU/VU pairs", () => {
  const func = parseAssembly(`
    vadd $v01, $v02, $v03
    addiu $t0, $t0, 16
    lqv $v18, 0, 0, $t8
    vor $v16, $v00, $v18.q0
  `);
  evalFunctionCost(func);
  assert.equal(formatAssembly(func, true, true), `
   1    vadd   $v01, $v02, $v03
   ^    addiu  $t0, $t0, 16
   2    lqv    $v18, 0, 0, $t8
***6    vor    $v16, $v00, $v18.q0`);
});

test("splits and lists a whole file while preserving source barriers", () => {
  const source = `#define ptr $t0
first:
  vadd $v01, $v02, $v03
  addiu ptr, ptr, 16
.align 8
second:
  lqv $v18, 0, 0, ptr
  vor $v16, $v00, $v18.q0
`;
  const func = parseAssembly(source, "example.S", false);
  const regions = selectFileRegions(func, true);
  assert.equal(regions.length, 2);
  for (const region of regions) evalFunctionCost(region);

  const listing = formatFileListing(func, regions, true);
  assert.match(listing, /^              #define ptr \$t0/m);
  assert.match(listing, /^              first:/m);
  assert.match(listing, /^   1            vadd \$v01, \$v02, \$v03/m);
  assert.match(listing, /^   \^            addiu ptr, ptr, 16/m);
  assert.match(listing, /^              \.align 8/m);
  assert.match(listing, /^   1            lqv \$v18, 0, 0, ptr/m);
  assert.match(listing, /^\*\*\*5            vor \$v16, \$v00, \$v18\.q0/m);
});

test("whole-file selection can skip unsupported instruction regions", () => {
  const func = parseAssembly(`
good:
  addiu $t0, $t0, 1
bad:
  made_up_op unknown_register
`, "example.S", false);
  const regions = selectFileRegions(func, true);
  assert.equal(regions.length, 2);
  assert.equal(regions[0].error, undefined);
  assert.match(regions[1].error.message, /Unknown register/);
});

test("whole-file formatting only replaces explicitly optimized regions", () => {
  const source = `#define ptr $t0
first:
  addiu ptr, ptr, 16
.align 8
second:
  vadd $v01, $v02, $v03
  addiu $t1, $t1, 16
`;
  const func = parseAssembly(source, "example.S", false);
  const regions = selectFileRegions(func);
  regions[1].asm.reverse();
  regions[1].optimized = true;

  assert.equal(formatOptimizedFile(func, regions), `#define ptr $t0
first:
  addiu ptr, ptr, 16
.align 8
second:
  addiu $t1, $t1, 16
  vadd $v01, $v02, $v03
`);
});

test("preprocessor directives split whole-file optimization regions", () => {
  const source = `  addiu $t0, $t0, 1
#define value $t1
  addiu value, value, 1
#if ENABLED
  vadd $v01, $v02, $v03
#endif
  addiu $t2, $t2, 1
`;
  const func = parseAssembly(source, "example.S", false);
  const regions = selectFileRegions(func);
  assert.equal(regions.length, 4);
  assert.deepEqual(regions.map(region => region.asm.length), [1, 1, 1, 1]);
  for (const region of regions) region.optimized = true;
  const output = formatOptimizedFile(func, regions);
  assert.match(output, /addiu \$t0, \$t0, 1\n#define value \$t1\n  addiu value, value, 1/);
  assert.match(output, /#if ENABLED\n  vadd \$v01, \$v02, \$v03\n#endif/);
});

test("whole-file regions record their nearest label and source lines", () => {
  const func = parseAssembly(`entry:
  addiu $t0, $t0, 1
  addiu $t1, $t1, 1
next:
  vadd $v01, $v02, $v03
`, "example.S", false);
  const regions = selectFileRegions(func);
  assert.deepEqual(regions.map(region => ({
    label: region.label,
    startLine: region.startLine,
    endLine: region.endLine,
  })), [
    {label: "entry", startLine: 2, endLine: 3},
    {label: "next", startLine: 5, endLine: 5},
  ]);
});

test("regions split by directives retain their enclosing label", () => {
  const func = parseAssembly(`entry:
  addiu $t0, $t0, 1
#if ENABLED
  addiu $t1, $t1, 1
#endif
`, "example.S", false);
  const regions = selectFileRegions(func);
  assert.deepEqual(regions.map(region => region.label), ["entry", "entry"]);
});

test("whole-file regions split calls and their delay slots from surrounding code", () => {
  const func = parseAssembly(`entry:
  addiu $t0, $t0, 1
  vadd $v01, $v02, $v03
  bal DMAWaitIdle
  addiu $t1, $t1, 1
  vxor $v04, $v05, $v06
  addiu $t2, $t2, 1
`, "example.S", false);
  const regions = selectFileRegions(func);
  assert.deepEqual(regions.map(region => ({
    ops: region.asm.map(line => line.op),
    callBarrier: region.callBarrier,
    label: region.label,
  })), [
    {ops: ["addiu", "vadd"], callBarrier: false, label: "entry"},
    {ops: ["bgezal", "addiu"], callBarrier: true, label: "entry"},
    {ops: ["vxor", "addiu"], callBarrier: false, label: "entry"},
  ]);
});
