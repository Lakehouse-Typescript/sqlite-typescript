# Reproduce the TypeScript engine

The main build uses the checked-in files in `src/generated`. This procedure reproduces those files from upstream sources on Linux x86-64. Use the same inputs for each regeneration.

| Input                                                                                              | Digest                                                                      |
| -------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| [SQLite 3.55.0 amalgamation](https://www.sqlite.org/2026/sqlite-amalgamation-3550000.zip)          | SHA3-256 `d1ae05ff834bde94ce8d795034d3727ea12fae09711b96703539ba580b824214` |
| [WASI SDK 27.0 for Linux x86-64](https://github.com/WebAssembly/wasi-sdk/releases/tag/wasi-sdk-27) | SHA-256 `b7d4d944c88503e4f21d84af07ac293e3440b1b6210bfd7fe78e0afd92c23bc2`  |

Extract the two archives into a scratch directory. Run these commands from the repository root, with `work` set to that directory.

```sh
work=/path/to/scratch
node tools/port/compile.mjs "$work/wasi-sdk-27.0-x86_64-linux" \
  "$work/sqlite-amalgamation-3550000" "$work/sqlite.wasm"
node tools/port/generate.mjs "$work/sqlite.wasm"
npm run typecheck
npm test
npm run test:reference
npm run test:crash
```

## Translation

1. `compile.mjs` verifies both amalgamation files and the SDK release. Clang emits a temporary WebAssembly module with names and types. The compile options select SQLite extensions. `platform.c` connects SQLite's operating system interface to typed host functions.
2. `read.mjs` reads the type, import, symbol, code, function table and data sections. Assertions check the compiler ABI.
3. `emit.mjs` maps structured blocks to labelled TypeScript control flow. It keeps 64-bit values in bigint, uses explicit width conversions and emits little-endian DataView operations. Pending reads are evaluated before a call or write can change their values.
4. `generate.mjs` emits ordinary TypeScript functions with the original SQLite symbols. `data.ts` contains initialized bytes such as parser tables and messages. Each connection owns a private copy of mutable state.
5. `src/runtime.ts` supplies numeric operations. `src/storage.ts` provides journal and file access. `src/wal.ts` transfers WAL index pages between connections at synchronous execution boundaries. Application callbacks restore the active mapping on return.

The temporary compiler module stays in the scratch directory. The npm runtime consists of JavaScript compiled from the TypeScript sources. Keep the source ID, checksums, release notes and notices aligned when updating SQLite. Verify each change with the reference suite and both crash-recovery directions.
