export function retryDelay(attempt: number): number {
  return Math.min(30_000, 2 ** attempt * 100);
}
