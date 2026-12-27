import { apiPostForm } from './api'

export type XmlImportMode = 'merge' | 'replace_drafts' | 'replace'

export interface XmlImportItem {
  file_name: string
  format: string
  format_short: string
  page_id: number | null
  page_rel_path: string | null
  blocks_count: number
  existing_blocks: number
  existing_drafts: number
  existing_human_blocks: number
  page_status: string | null
  fallback_labels: number
  status: 'matched' | 'unmatched' | 'invalid' | 'skipped'
  reason_code: string | null
  reason: string | null
}

export interface XmlImportPreview {
  total_xml_files: number
  formats: string[]
  matched_count: number
  matched_pages_count: number
  unmatched_count: number
  invalid_count: number
  total_blocks: number
  fallback_labels_total: number
  pages_with_existing: number
  existing_blocks_total: number
  existing_drafts_total: number
  existing_human_blocks_total: number
  verified_pages_affected: number
  items: XmlImportItem[]
}

export interface XmlImportResult extends XmlImportPreview {
  mode: XmlImportMode
  pages_updated: number
  blocks_imported: number
  blocks_removed: number
}

function buildForm(files: File[], mode?: XmlImportMode): FormData {
  const form = new FormData()
  for (const file of files) {
    form.append('files', file, file.name)
  }
  if (mode) {
    form.append('mode', mode)
  }
  return form
}

export function previewXmlImport(projectId: number, files: File[]): Promise<XmlImportPreview> {
  return apiPostForm<XmlImportPreview>(
    `/projects/${projectId}/import-annotations/preview`,
    buildForm(files),
  )
}

export function commitXmlImport(
  projectId: number,
  files: File[],
  mode: XmlImportMode,
): Promise<XmlImportResult> {
  return apiPostForm<XmlImportResult>(
    `/projects/${projectId}/import-annotations`,
    buildForm(files, mode),
  )
}
