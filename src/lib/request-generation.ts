/**
 * Monotonic request generation used to discard stale asynchronous results.
 *
 * A caller begins a request to obtain a token, invalidates the generation
 * whenever the relevant inputs change, and only accepts a result while its
 * token is still current. Invalidation is independent of the underlying
 * request: the request may still be in flight, but its result must be ignored.
 */
export class RequestGeneration {
  private current = 0;

  /** Starts a new generation and returns its token. */
  begin(): number {
    this.current += 1;
    return this.current;
  }

  /**
   * Marks every previously issued token stale (for example because an input
   * changed or a dialog closed).
   */
  invalidate(): void {
    this.current += 1;
  }

  /** True when `token` still belongs to the current generation. */
  accepts(token: number): boolean {
    return token === this.current;
  }
}
