/**
 * Lightweight hardware inventory collection.
 *
 * Kept outside the 21-stage collector so the frozen Python command golden
 * (`test/collect/golden/commands.json`) stays byte-identical. One optional
 * `nvidia-smi` query yields GPU model + driver version; a host without
 * NVIDIA tooling simply reports no items.
 */
import type { InventoryItem } from '../storage/inventory';
import { NVIDIA_SMI } from './commands';

export const GPU_INVENTORY_COMMAND =
  `${NVIDIA_SMI} --query-gpu=name,driver_version,memory.total --format=csv,noheader,nounits`;

export interface InventoryRunner {
  run(
    command: string,
    timeoutMs?: number,
  ): Promise<{ stdout: string; stderr?: string; exitStatus?: number | null }> | { stdout: string; stderr?: string; exitStatus?: number | null };
}

export interface ParseGpuInventoryResult {
  items: InventoryItem[];
  error: string | null;
}

/** Parses `name, driver_version, memory.total` CSV rows. */
export function parseGpuInventory(stdout: string): ParseGpuInventoryResult {
  const items: InventoryItem[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (/not found|no devices|has failed|failed because/i.test(trimmed)) {
      return { items: [], error: trimmed };
    }
    const fields = trimmed.split(',').map((field) => field.trim());
    if (fields.length < 2 || !fields[0]) continue;
    const name = fields[0];
    const driver = fields[1] || null;
    const memory = fields[2] || null;
    items.push({
      kind: 'gpu',
      name,
      version: driver,
      detail: memory ? `显存 ${memory} MiB` : null,
    });
  }
  return { items, error: null };
}

export async function collectHostInventory(
  hostName: string,
  runner: InventoryRunner,
  timeoutMs = 15_000,
): Promise<{ hostName: string; items: InventoryItem[]; error: string | null }> {
  try {
    const result = await runner.run(GPU_INVENTORY_COMMAND, timeoutMs);
    const exitStatus = result.exitStatus ?? 0;
    if (exitStatus !== 0) {
      return { hostName, items: [], error: (result.stderr || '').trim() || `nvidia-smi exited ${exitStatus}` };
    }
    const parsed = parseGpuInventory(result.stdout ?? '');
    return { hostName, items: parsed.items, error: parsed.error };
  } catch (error) {
    return { hostName, items: [], error: error instanceof Error ? error.message : String(error) };
  }
}
