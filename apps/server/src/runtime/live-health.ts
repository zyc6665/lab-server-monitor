export class LiveHealth {
  private since?: number;

  constructor(private lost: boolean) {}

  observe(healthy: boolean, now: number): 'lost' | 'restored' | undefined {
    if (healthy !== this.lost) {
      this.since = undefined;
      return;
    }
    this.since ??= now;
    if (now - this.since < (healthy ? 30_000 : 60_000)) return;
    this.since = undefined;
    this.lost = !healthy;
    return healthy ? 'restored' : 'lost';
  }
}
