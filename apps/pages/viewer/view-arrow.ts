// A view embed's decoder for a Parquet or CSV source: Sift's WASM turns the
// Parquet bytes into one Arrow IPC stream, and a CSV source arrives as Arrow
// IPC already. Imports @nteract/sift/wasm directly rather than the full UI
// barrel so headless decoding loads no table UI, pretext, or popover code.
// The bytes may back several views on a Page; a view never transfers or
// changes them, and nothing stays in Sift's WASM store.
import initSiftWasm, { parquet_to_ipc_bounded } from "@nteract/sift/wasm";

let configuredWasmUrl: string | undefined;
let initializing: Promise<void> | null = null;

/**
 * Configure the URL of Sift's WASM binary for headless Parquet decoding.
 */
export function setParquetWasmUrl(url: string): void {
  configuredWasmUrl = url;
}

function limit(value: number | undefined, fallback: number, name: string): number {
  const result = value ?? fallback;
  if (!Number.isInteger(result) || result <= 0 || result > 0xffff_ffff) {
    throw new Error(`${name} must be a positive integer no greater than 4294967295`);
  }
  return result;
}

async function ensureParquetWasm(): Promise<void> {
  initializing ??= (async () => {
    const input = configuredWasmUrl?.startsWith("data:")
      ? await (await fetch(configuredWasmUrl)).arrayBuffer()
      : configuredWasmUrl;
    await initSiftWasm({ module_or_path: input });
  })().catch((error: unknown) => {
    initializing = null;
    throw error;
  });
  return initializing;
}

/**
 * Whether `bytes` start with Parquet's magic, as Sift's loadTableFile tells
 * Parquet from Arrow IPC.
 */
export const isParquet = (bytes: Uint8Array): boolean =>
  bytes[0] === 0x50 && bytes[1] === 0x41 && bytes[2] === 0x52 && bytes[3] === 0x31;

/**
 * A source's normalized bytes (normalized-bytes.ts) as Arrow IPC, the
 * dataset a view reads: Parquet decoded within `limits` (sift-dataset.ts
 * DATAFRAME_LIMITS), and Arrow IPC, a CSV the source store converted within
 * the same limits, as it is.
 */
export async function decodeArrow(
  bytes: Uint8Array,
  {
    maxBytes,
    maxRows,
    maxColumns,
    maxDecodedBytes,
  }: { maxBytes?: number; maxRows?: number; maxColumns?: number; maxDecodedBytes?: number } = {},
): Promise<Uint8Array> {
  if (!isParquet(bytes)) return bytes;
  const maxBytesLimit = limit(maxBytes, 16 * 1024 * 1024, "maxBytes");
  const maxRowsLimit = limit(maxRows, 100_000, "maxRows");
  const maxColumnsLimit = limit(maxColumns, 256, "maxColumns");
  const maxDecodedLimit = limit(maxDecodedBytes, 128 * 1024 * 1024, "maxDecodedBytes");
  if (bytes.byteLength > maxBytesLimit) {
    throw new Error(
      `Table file exceeds input bytes limit (${bytes.byteLength} > ${maxBytesLimit})`,
    );
  }
  if (bytes.byteLength === 0) throw new Error("Table file is empty");
  // Own a snapshot before the first await, matching Sift's parquetToArrowStream.
  const snapshot = new Uint8Array(bytes);
  await ensureParquetWasm();
  try {
    return parquet_to_ipc_bounded(snapshot, maxRowsLimit, maxColumnsLimit, maxDecodedLimit);
  } catch (error) {
    throw error instanceof Error ? error : new Error(String(error));
  }
}
