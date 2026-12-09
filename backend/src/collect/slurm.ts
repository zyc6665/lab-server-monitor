/** Read-only Slurm cluster snapshot (`sinfo` + `squeue`). */
export const SLURM_NODE_COMMAND = 'sinfo --noheader --format="%P|%a|%D|%t|%N"';
export const SLURM_JOB_COMMAND =
  'squeue --noheader --format="%i|%u|%P|%j|%T|%M|%N"';

export interface SlurmRunner {
  run(
    command: string,
    timeoutMs?: number,
  ): Promise<{ stdout: string; stderr?: string; exitStatus?: number | null }> | { stdout: string; stderr?: string; exitStatus?: number | null };
}

export interface SlurmNode {
  partition: string;
  availability: string;
  nodes: number;
  state: string;
  node_list: string;
}

export interface SlurmJob {
  id: string;
  user: string;
  partition: string;
  name: string;
  state: string;
  time: string;
  node_list: string;
}

export interface SlurmSnapshot {
  available: boolean;
  message: string | null;
  nodes: SlurmNode[];
  jobs: SlurmJob[];
}

function lines(stdout: string): string[] {
  return stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

export function parseSinfo(stdout: string): SlurmNode[] {
  return lines(stdout).map((line) => {
    const [partition = '', availability = '', count = '0', state = '', nodeList = ''] =
      line.split('|').map((field) => field.trim());
    return {
      partition: partition.replace(/\*$/, ''),
      availability,
      nodes: Number.parseInt(count, 10) || 0,
      state,
      node_list: nodeList,
    };
  });
}

export function parseSqueue(stdout: string): SlurmJob[] {
  return lines(stdout).map((line) => {
    const [id = '', user = '', partition = '', name = '', state = '', time = '', nodeList = ''] =
      line.split('|').map((field) => field.trim());
    return { id, user, partition, name, state, time, node_list: nodeList };
  });
}

/** Runs both queries; a failing command yields `available:false` rather than throwing. */
export async function collectSlurm(hostName: string, runner: SlurmRunner): Promise<SlurmSnapshot & { host_name: string }> {
  try {
    const nodesResult = await runner.run(SLURM_NODE_COMMAND, 10_000);
    if ((nodesResult.exitStatus ?? 0) !== 0) {
      return {
        host_name: hostName,
        available: false,
        message: (nodesResult.stderr || '').trim() || 'sinfo 执行失败',
        nodes: [],
        jobs: [],
      };
    }
    const jobsResult = await runner.run(SLURM_JOB_COMMAND, 10_000);
    const jobsAvailable = (jobsResult.exitStatus ?? 0) === 0;
    return {
      host_name: hostName,
      available: true,
      message: jobsAvailable ? null : (jobsResult.stderr || '').trim() || 'squeue 执行失败',
      nodes: parseSinfo(nodesResult.stdout ?? ''),
      jobs: jobsAvailable ? parseSqueue(jobsResult.stdout ?? '') : [],
    };
  } catch (error) {
    return {
      host_name: hostName,
      available: false,
      message: error instanceof Error ? error.message : String(error),
      nodes: [],
      jobs: [],
    };
  }
}
