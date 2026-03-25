import type { PublicScoreboardProjection } from "@station-fighters/event-contracts";

export function subscribeLocalProjection(
  url: string,
  onUpdate: (projection: PublicScoreboardProjection) => void,
  intervalMs = 1000
): () => void {
  let active = true;
  let timer: number | undefined;

  const tick = async () => {
    if (!active) {
      return;
    }
    try {
      const response = await fetch(url);
      if (response.ok) {
        const projection = (await response.json()) as PublicScoreboardProjection;
        onUpdate(projection);
      }
    } finally {
      if (active) {
        timer = window.setTimeout(tick, intervalMs);
      }
    }
  };

  void tick();

  return () => {
    active = false;
    if (timer) {
      window.clearTimeout(timer);
    }
  };
}
