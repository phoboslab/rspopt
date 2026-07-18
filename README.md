# rspopt

`rspopt` is a standalone frontend for applying RSPL's RSP instruction scheduler
and cycle evaluator directly to assembly. It can inspect a whole hand-written
`.S` file or optimize a selected basic block or loop body.

The optimizer under `lib/optimizer` was copied from
[HailToDodongo/rspl](https://github.com/HailToDodongo/rspl) The small supporting 
modules were copied or adapted from the same project. Modified files say so in 
their source. The original Apache-2.0 license is included in `LICENSE`.

## Usage

Evaluate the ULC radix-2 loop and show the predicted issue cycle for each
instruction:

```sh
node rspopt.mjs eval src/audio/rsp_ulc.S
  --from .fft_vector_butterfly --to .fft_radix4_setup --listing
```

Use `--markers` to show the compact notation used by RSPL's debug output. It
implies `--listing`: `*` marks each empty issue cycle before an instruction,
while `^` marks an SU/VU instruction paired with the preceding instruction.

```sh
node rspopt.mjs eval src/audio/rsp_ulc.S \
  --from .stereo_vectors --to .stereo_vectors_end --markers
```

Omit `--from` and `--to` to list the whole file. Source text is preserved, and
the cycle count restarts at labels, directives, macros, and other frontend
barriers:

```sh
node rspopt.mjs eval src/audio/rsp_mixer.S --markers
```

Search for a lower-cost ordering and write the selected region to a file:

```sh
node rspopt.mjs optimize src/audio/rsp_ulc.S \
  --from .fft_vector_butterfly --to .fft_radix4_setup \
  --time 5000 --output /tmp/radix2.S
```

Whole-file optimization is deliberately explicit. It optimizes analyzable
regions independently, keeps only strict cycle-count improvements, and leaves
directives, labels, macros, unsupported regions, short regions, and regions
containing calls untouched. Calls and their delay slots are isolated as
barriers, allowing the code immediately before and after them to be optimized
independently. For `--all`, `--time` is a total search budget divided between
candidate regions. Its diagnostic output identifies each region by label and
source lines, and reports whether it was improved, tried without improvement,
or skipped with the reason:

```sh
node rspopt.mjs optimize src/audio/rsp_ulc.S \
  --all --time 5000 --output /tmp/rsp_ulc.S
```

Run the frontend tests with:

```sh
npm test --prefix rspopt
```

## Scope and safety

- Simple object-like `#define` aliases are resolved without running the C
  preprocessor, including aliases from recursively discovered assembly
  `#include` files. Numeric and named GPRs (including the `s8` alias for `fp`),
  libdragon's `ra2` alias, vector registers, memory operands, and `b`, `bal`,
  `beqz`, `bnez`, and `move` pseudos are normalized.
- Leading comment blocks, blank-line grouping, and inline comments are attached
  to their instruction and move with it when the scheduler changes its position.
- Labels, assembler directives, preprocessor directives, unknown uppercase
  macros, and known lowercase call macros such as `jal_and_j` split whole-file
  regions. Calls and their architectural delay slots form dedicated barriers.
  Memory operations carry a shared barrier, preserving their relative order
  while allowing independent arithmetic between them to move.
- The evaluator models linear instruction regions. It does not infer branch
  probabilities or loop trip counts. The whole-file total is the sum of
  independently evaluated regions, not an estimate of one execution path.
- In whole-file listings, regions containing syntax the lightweight frontend
  cannot analyze are preserved but left unannotated. Semicolon-separated
  explicit SU/VU pairs are currently treated as barriers.
- A lower estimated cycle count is a candidate, not a correctness proof. Diff
  the result, assemble it, compare output bit-for-bit, and benchmark it on an
  emulator or hardware before adopting it.

The copied evaluator has one rspopt-specific correction: it only forms an
SU/VU pair when both instructions can issue on the upcoming cycle. This avoids
stalling a ready instruction behind a dependent paired instruction. It still
does not model issuing the second half ahead of a stalled first half.
