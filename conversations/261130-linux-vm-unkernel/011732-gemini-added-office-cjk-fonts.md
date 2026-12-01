# Handoff Note — 011732 · gemini · added-office-cjk-fonts

## Inherited context

- Thread: `conversations/261130-linux-vm-unkernel/`
- Prior note: `conversations/261130-linux-vm-unkernel/011653-gemini-deployed-wisp-and-r2-cdn.md`

## Work done this session

- [x] **Added reproducible open-licensed Office metric-compatible + Chinese (CJK) font stager (`scripts/stage-office-fonts.ts`)**:
  - Downloads, SHA-256 verifies, and stages 34 font files into `node_modules/.cache/dsh-vm/libreoffice-wasm/fonts/` + `prebuilds.json` (`engine.fonts` and `engine.fontFaces`):
    - `Carlito` (4 faces) → 1:1 metric match for `Calibri` / `Aptos`
    - `Caladea` (4 faces, pinned LibreOffice `crosextrafonts-20130214`) → 1:1 metric match for `Cambria`
    - `Liberation Sans / Serif / Mono` (12 faces) → 1:1 metric match for `Arial`, `Times New Roman`, `Courier New`
    - `Liberation Sans Narrow` (4 faces) → 1:1 metric match for `Arial Narrow`
    - `OpenSymbol` (`opens___.ttf`) + `DejaVu` (4 faces) → bullets, math, and broad Unicode symbols
    - `Noto Sans SC` (Regular/Bold SubsetOTF) → `微软雅黑` / `等线` / `黑体` / `PingFang SC`
    - `Noto Serif SC` (Regular/Bold SubsetOTF) → `宋体` / `仿宋` / `Songti SC`
    - `LXGW WenKai` (Regular TTF) → `楷体` / `KaiTi` / `STKaiti`
- [x] **Upgraded `src/worker/modules/office/runner.ts` font resolution & MEMFS discipline**:
  - Fetches the full font suite in parallel alongside `soffice.wasm` when Office WASM loads (`cdn.dsh.1919114.xyz`, where `.ttf`/`.otf` automatically return `cf-cache-status: HIT`).
  - Added complete VCL `FontSubstitutions` (`registrymodifications.xcu`), Fontconfig `<alias>` rules (`fonts.conf`), and `Module.dshResolveSystemFontFaces(request)` mounting only the requested/fallback families into WASM `MEMFS` per conversion so English documents avoid 58 MB of CJK `MEMFS` copies while Chinese documents render with exact CJK faces.
- [x] **Verified with `pdffonts` & PNG pixel inspection (`tests/unit/office-bridge.test.ts`)**:
  - Confirmed `Calibri -> Carlito`, `Times New Roman -> LiberationSerif`, `微软雅黑 -> NotoSansSC-Regular`, `宋体 -> NotoSerifSC-Regular`, and `楷体 -> LXGWWenKai-Regular` are subset-embedded in exported PDFs (`emb=yes sub=yes uni=yes`) and render crisp dark glyphs in `renderImages` PNG output (`3/3` pass).

## Current state

| File | Change |
| --- | --- |
| `scripts/stage-office-fonts.ts` | Downloads, SHA-256 checks, and stages 34 Office metric-compatible + CJK `.ttf`/`.otf` fonts |
| `src/worker/modules/office/runner.ts` | Added VCL + Fontconfig substitution tables and `dshResolveSystemFontFaces` on-demand `MEMFS` mounter |
| `tests/unit/office-bridge.test.ts` | Added `pdffonts` + Chinese PNG rendering verification (`3/3` pass) |
