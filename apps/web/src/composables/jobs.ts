import type { Job } from '../types';

type Api = <T>(path: string, options?: RequestInit) => Promise<T>;

export async function waitForJob(api: Api, jobId: string, signal: AbortSignal): Promise<Job> {
  for (let attempt = 0; !signal.aborted; attempt += 1) {
    const job = await api<Job>(`/jobs/${jobId}`, { signal });
    if (job.state === 'succeeded') return job;
    if (job.state === 'failed' || job.state === 'cancelled') throw new Error(`服务端任务未完成：${job.errorCode ?? job.state}`);
    await new Promise<void>((resolve, reject) => {
      const abort = (): void => { clearTimeout(timer); reject(new DOMException('页面已离开，服务端任务仍可继续', 'AbortError')); };
      const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); }, [1000, 2000, 5000][Math.min(attempt, 2)]);
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
    });
  }
  throw new DOMException('页面已离开，服务端任务仍可继续', 'AbortError');
}
