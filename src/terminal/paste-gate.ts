/**
 * Serializes terminal paste attempts.
 *
 * Reading the clipboard and asking for risk confirmation are both async; two
 * fast shortcuts/events could otherwise open two dialogs and paste twice.
 */
export class PasteGate {
  private pending = false;

  /** Starts `task` unless another paste is already in flight. */
  run(task: () => Promise<unknown>): boolean {
    if (this.pending) {
      return false;
    }
    this.pending = true;
    let result: Promise<unknown>;
    try {
      result = task();
    } catch (error) {
      result = Promise.reject(error);
    }
    void result
      .catch(() => undefined)
      .finally(() => {
        this.pending = false;
      });
    return true;
  }
}
