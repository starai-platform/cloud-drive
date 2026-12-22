export interface UploadEntry { file: File; relativePath: string }
export interface UploadRejection { name: string; message: string }
export interface UploadSelection { files: UploadEntry[]; directories: string[]; rejected: UploadRejection[] }
export interface UploadBatchResult { taskIds: string[]; directories: number; rejected: UploadRejection[] }

export function uploadPathParts(value: string): string[] {
  const parts = value.normalize('NFC').split('/');
  if (parts.some(part => !part.trim() || part === '.' || part === '..' || /[\\:\u0000-\u001f\u007f]/.test(part) || new TextEncoder().encode(part).length > 180)) throw new Error('名称或相对路径无效');
  if (new TextEncoder().encode(parts.join('/')).length > 1024) throw new Error('相对路径超过 1,024 字节');
  return parts;
}

export function selectedFiles(files: readonly File[]): UploadSelection {
  return { files: files.map(file => ({ file, relativePath: file.webkitRelativePath || file.name })), directories: [], rejected: [] };
}

export function isFileDrag(transfer: DataTransfer | null): boolean {
  return !!transfer && (Array.from(transfer.types).includes('Files') || Array.from(transfer.items).some(item => item.kind === 'file'));
}

const isFileEntry = (entry: FileSystemEntry): entry is FileSystemFileEntry => entry.isFile;
const isDirectoryEntry = (entry: FileSystemEntry): entry is FileSystemDirectoryEntry => entry.isDirectory;
const entryFile = (entry: FileSystemFileEntry): Promise<File> => new Promise((resolve, reject) => entry.file(resolve, reject));
const readEntries = (reader: FileSystemDirectoryReader): Promise<FileSystemEntry[]> => new Promise((resolve, reject) => reader.readEntries(resolve, reject));

async function collectEntry(entry: FileSystemEntry, parent: string, selection: UploadSelection): Promise<void> {
  const relativePath = parent ? `${parent}/${entry.name}` : entry.name;
  try {
    uploadPathParts(relativePath);
    if (isFileEntry(entry)) { selection.files.push({ file: await entryFile(entry), relativePath }); return; }
    if (!isDirectoryEntry(entry)) return;
    selection.directories.push(relativePath);
    const reader = entry.createReader();
    // Chromium may return only 100 entries per read; an empty batch ends the directory.
    for (let batch = await readEntries(reader); batch.length; batch = await readEntries(reader)) {
      for (const child of batch) await collectEntry(child, relativePath, selection);
    }
  } catch (error) { selection.rejected.push({ name: relativePath, message: error instanceof Error ? error.message : '无法读取此文件或目录' }); }
}

export async function droppedFiles(transfer: DataTransfer): Promise<UploadSelection> {
  // Capture every handle synchronously while the drop event's data store is readable.
  const snapshots = Array.from(transfer.items).filter(item => item.kind === 'file').map(item => {
    const source: DataTransferItem & { getAsEntry?: () => FileSystemEntry | null } = item;
    return { entry: source.getAsEntry?.() ?? source.webkitGetAsEntry?.() ?? null, file: source.getAsFile() };
  });
  const fallback = Array.from(transfer.files);
  if (!snapshots.length) return selectedFiles(fallback);
  const selection: UploadSelection = { files: [], directories: [], rejected: [] };
  for (const snapshot of snapshots) {
    if (snapshot.entry) await collectEntry(snapshot.entry, '', selection);
    else if (snapshot.file) selection.files.push({ file: snapshot.file, relativePath: snapshot.file.name });
  }
  return selection;
}
