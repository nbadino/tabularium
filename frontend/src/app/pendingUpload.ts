/**
 * Files chosen on the home before their project existed. The project page takes them once, on
 * opening, and sends them with its own upload (batches, retries, report): there is one uploader.
 */
let pending: { projectId: number; files: File[] } | null = null

export function leaveUpload(projectId: number, files: File[]): void {
  pending = files.length ? { projectId, files } : null
}

export function takeUpload(projectId: number): File[] | null {
  if (pending?.projectId !== projectId) return null
  const { files } = pending
  pending = null
  return files
}

/** A name to start from: the folder, or the only file. Several loose files say nothing. */
export function suggestedProjectName(files: File[]): string {
  const folder = files[0]?.webkitRelativePath?.split('/')[0]
  if (folder) return folder
  return files.length === 1 ? files[0].name.replace(/\.[^.]+$/, '') : ''
}
