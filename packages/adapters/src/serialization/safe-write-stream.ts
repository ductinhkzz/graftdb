import { createWriteStream, type WriteStream } from 'node:fs';

/**
 * Wraps a Node `WriteStream` so asynchronous `'error'` events (ENOSPC, EACCES, etc.)
 * are captured deterministically instead of throwing unhandled event crashes.
 */
export interface SafeWriteStream {
  readonly stream: WriteStream;
  write(chunk: string): Promise<void>;
  close(): Promise<void>;
  destroy(): void;
  getError(): Error | null;
}

export function openSafeWriteStream(
  filePath: string,
  options: { readonly encoding: 'utf8'; readonly mode: number; readonly flags?: string },
): SafeWriteStream {
  const stream = createWriteStream(filePath, options);
  let streamError: Error | null = null;

  stream.on('error', (error) => {
    streamError ??= error instanceof Error ? error : new Error(String(error));
  });

  const throwIfErrored = (): void => {
    if (streamError !== null) {
      throw streamError;
    }
  };

  return {
    stream,
    getError: () => streamError,
    async write(chunk: string): Promise<void> {
      throwIfErrored();
      if (stream.write(chunk)) {
        return;
      }
      await new Promise<void>((resolve, reject) => {
        const onDrain = (): void => {
          stream.off('error', onError);
          resolve();
        };
        const onError = (error: Error): void => {
          stream.off('drain', onDrain);
          reject(error);
        };
        stream.once('drain', onDrain);
        stream.once('error', onError);
      });
      throwIfErrored();
    },
    close(): Promise<void> {
      if (streamError !== null) {
        return Promise.reject(streamError);
      }
      if (stream.destroyed || stream.writableEnded) {
        return Promise.resolve();
      }
      return new Promise<void>((resolve, reject) => {
        const onFinish = (): void => {
          stream.off('error', onError);
          resolve();
        };
        const onError = (error: Error): void => {
          stream.off('finish', onFinish);
          reject(error);
        };
        stream.once('finish', onFinish);
        stream.once('error', onError);
        stream.end();
      });
    },
    destroy(): void {
      if (!stream.destroyed) {
        stream.destroy();
      }
    },
  };
}
