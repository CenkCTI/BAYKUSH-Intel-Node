export interface QueueRetryDecision {
  state: "FAILED" | "CANCELLED";
  delaySeconds: number;
  failureCode: string;
  message: string;
}
const TRANSIENT_QUEUE_ERROR = /timeout|deadlock|serialization|connection|econn|etimedout|rate.?limit|temporar|unavailable|too many/i;
export function classifyQueueFailure(error: unknown, attemptCount: number, maxAttempts: number, kind: string): QueueRetryDecision {
  const message = (error instanceof Error ? error.message : "Unknown queue failure").slice(0, 500);
  const retryable = TRANSIENT_QUEUE_ERROR.test(message);
  const terminal = !retryable || attemptCount >= maxAttempts;
  return {
    state: terminal ? "CANCELLED" : "FAILED",
    delaySeconds: terminal ? 0 : Math.min(300, 5 * 2 ** Math.max(0, attemptCount - 1)),
    failureCode: `${kind}_${terminal ? "TERMINAL" : "RETRYABLE"}`,
    message,
  };
}
