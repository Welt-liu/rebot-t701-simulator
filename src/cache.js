// Register and persist after the first frame so worker installation and cache
// writes do not compete with the initial model download or compilation.
export async function persistRuntime() {
  if (!('serviceWorker' in navigator) || !window.isSecureContext) return;
  await navigator.serviceWorker.register(new URL('../../../sw.js', import.meta.url), { updateViaCache: 'none' });
  const worker = (await navigator.serviceWorker.ready).active;
  if (!worker) return;
  const urls = performance.getEntriesByType('resource').map((entry) => entry.name);
  await new Promise((resolve) => {
    const channel = new MessageChannel();
    const timer = setTimeout(() => { channel.port1.close(); resolve(); }, 30_000);
    channel.port1.onmessage = () => { clearTimeout(timer); channel.port1.close(); resolve(); };
    worker.postMessage({ type: 'CACHE_RUNTIME', urls }, [channel.port2]);
  });
}
