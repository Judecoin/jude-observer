const CACHE_IO_DEADLINE_MS = 250;

export async function boundedCacheOperation<T>(operation: () => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(operation),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Explorer cache deadline exceeded")), CACHE_IO_DEADLINE_MS);
      }),
    ]);
  } finally { clearTimeout(timer); }
}

export type BufferedCacheResponse = {
  body: string;
  status: number;
  statusText: string;
  headers: [string, string][];
};

export async function bufferCacheResponse(response: Response): Promise<BufferedCacheResponse> {
  return {
    body: await boundedCacheOperation(() => response.text()),
    status: response.status,
    statusText: response.statusText,
    headers: [...response.headers.entries()],
  };
}

export function restoreCacheResponse(response: BufferedCacheResponse): Response {
  return new Response(response.body, {
    status: response.status, statusText: response.statusText, headers: response.headers,
  });
}
