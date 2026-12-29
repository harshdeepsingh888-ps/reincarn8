/**
 * An error in words. A database that nobody answers at gives an
 * AggregateError, one error for each address tried (localhost is both ::1
 * and 127.0.0.1), and its own message is empty.
 */
export function describeError(error: unknown): string {
  if (!(error instanceof Error)) {
    return String(error);
  }
  if (error.message !== "") {
    return error.message;
  }
  if (error instanceof AggregateError) {
    return [...new Set(error.errors.map(describeError))].join(", ");
  }
  return error.name;
}
