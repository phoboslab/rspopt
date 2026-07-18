/** Modified for rspopt from RSPL's branch operation helpers. @license Apache-2.0 */
const BRANCH_INVERT = {
  beq: "bne", bne: "beq", bgezal: "bltzal", bltzal: "bgezal",
  bgez: "bltz", bltz: "bgez", blez: "bgtz", bgtz: "blez",
};

export function invertBranchOp(op) {
  if (!BRANCH_INVERT[op]) throw new Error(`Cannot invert branch operation: ${op}`);
  return BRANCH_INVERT[op];
}
