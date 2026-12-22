import { ref, shallowRef } from 'vue';
import { errorMessage } from '../api';

export function useTask() {
  const busy = ref(false);
  const error = ref('');
  const requestId = ref('');
  const notice = shallowRef('');
  async function run(action: () => Promise<void>): Promise<boolean> {
    if (busy.value) return false;
    busy.value = true;
    error.value = '';
    requestId.value = '';
    try { await action(); return true; }
    catch (cause) { error.value = errorMessage(cause); requestId.value = cause instanceof Error && 'requestId' in cause && typeof cause.requestId === 'string' ? cause.requestId : ''; return false; }
    finally { busy.value = false; }
  }
  return { busy, error, requestId, notice, run };
}
