// jsdom setup: Mesh's wallet code probes `window.cardano` for CIP-30 wallets.
if (typeof window !== "undefined" && !window.cardano) {
  (window as unknown as { cardano: Record<string, unknown> }).cardano = {};
}
