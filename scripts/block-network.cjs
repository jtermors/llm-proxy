// Preload for smoke tests: every outbound fetch fails, so no upstream (paid or otherwise) call can happen.
globalThis.fetch = async () => {
  throw new Error('network blocked in smoke test');
};
