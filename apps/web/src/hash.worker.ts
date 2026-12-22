import { createSHA256 } from 'hash-wasm';

self.onmessage = async (event: MessageEvent<File>) => {
  try {
    const hash = await createSHA256();
    hash.init();
    const file = event.data;
    const blockSize = 8 * 1024 * 1024;
    for (let offset = 0; offset < file.size; offset += blockSize) {
      hash.update(new Uint8Array(await file.slice(offset, offset + blockSize).arrayBuffer()));
      self.postMessage({ progress: Math.min(offset + blockSize, file.size) });
    }
    self.postMessage({ sha256: hash.digest('hex') });
  } catch { self.postMessage({ error: '无法读取文件并计算摘要' }); }
};
