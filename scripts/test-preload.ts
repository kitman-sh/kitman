// Disposes Code Mode guests after each test file, as apps/mcp's Vitest setup does; apps/worker's image has no apps/mcp.
const codeModeSetup = `${import.meta.dir}/../apps/mcp/src/code-mode.test-setup.ts`

if (await Bun.file(codeModeSetup).exists()) await import(codeModeSetup)
