# Browser network CI

The former advisory job selected network tests on Chrome. Both browser matrix jobs now select the full suite. Deployment depends on both jobs passing. The README describes this change.

Playwright discovery lists six network cases per project. Five belong to the Chrome-only group, and the VM network case checks Wasm JSPI support at runtime. Discovery and workflow YAML validation were performed locally. Browser execution remains to be verified in CI.
