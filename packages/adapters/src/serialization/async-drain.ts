/**
 * Sequentially consumes an AsyncIterable via promise chaining (zero `await` inside loops).
 */
export function drainAsyncIterable<T>(
  iterable: AsyncIterable<T>,
  handler: (item: T) => Promise<void>,
): Promise<void> {
  const iterator = iterable[Symbol.asyncIterator]();
  const next = (): Promise<void> =>
    iterator.next().then((step) => {
      if (step.done) return undefined;
      return handler(step.value).then(() => next());
    });
  return next();
}
