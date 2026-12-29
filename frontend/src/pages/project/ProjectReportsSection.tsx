import { Module, Progress, WarnNotice } from '../../app/ui'
import { tn, useI18n } from '../../i18n'
import type { Project, ScanReport } from '../../lib/types'
import { cleanErrorPath } from './helpers'
import type { FolderCheckResult, ScanProgress } from './useProjectUploads'

interface ProjectReportsSectionProps {
  project: Project | null
  error: unknown
  canEdit: boolean
  busy: boolean
  uploading: boolean
  scanProgress: ScanProgress
  folderCheck: FolderCheckResult | null
  onDismissFolderCheck: () => void
  onUploadMissing: (files: File[]) => void
  report: ScanReport | null
  onClearReport: () => void
  failedFiles: File[]
  onRetryFailed: (files: File[]) => void
}

export function ProjectReportsSection({
  project,
  error,
  canEdit,
  busy,
  uploading,
  scanProgress,
  folderCheck,
  onDismissFolderCheck,
  onUploadMissing,
  report,
  onClearReport,
  failedFiles,
  onRetryFailed,
}: ProjectReportsSectionProps) {
  const { t } = useI18n()
  const errorCount = report?.errors.length ?? 0

  return (
    <>
      {busy && (
        <div className="mb-3">
          <Module tab={t('project.scanningTitle')}>
            <p className="text-sm">{t('project.scanningBody')}</p>
            <p className="mt-1 max-w-[80ch] text-xs text-[color:var(--color-ink-2)]">
              {scanProgress.total > 0
                ? `File ${scanProgress.current}/${scanProgress.total}${scanProgress.file ? ` · ${scanProgress.file}` : ''}`
                : t('project.scanningHint')}
            </p>
            <Progress
              className="mt-2"
              label={t('project.scanningLabel')}
              indeterminate={scanProgress.total <= 0}
              value={scanProgress.current}
              min={0}
              max={Math.max(1, scanProgress.total)}
              valueText={
                scanProgress.total > 0 ? `${scanProgress.current}/${scanProgress.total}` : undefined
              }
            />
          </Module>
        </div>
      )}

      {folderCheck && (
        <div className="mb-3">
          <Module
            tab={t('project.checkFolder')}
            quiet
            aux={
              <button type="button" className="btn btn-sm" onClick={onDismissFolderCheck}>
                {t('common.close')}
              </button>
            }
          >
            {folderCheck.missing.length === 0 ? (
              <p role="status" className="text-sm">
                {t('project.checkAllPresent', {
                  total: folderCheck.total,
                  folder: folderCheck.folder,
                })}
              </p>
            ) : (
              <>
                <p role="status" className="text-sm">
                  {tn('project.checkMissing', folderCheck.missing.length, {
                    total: folderCheck.total,
                    folder: folderCheck.folder,
                  })}
                </p>
                <ul className="mono mt-2 max-h-48 overflow-auto text-2xs">
                  {folderCheck.missing.map((f, i) => (
                    <li key={i} className="break-all">
                      {f.webkitRelativePath || f.name}
                    </li>
                  ))}
                </ul>
                {canEdit && (
                  <button
                    type="button"
                    className="btn btn-primary mt-2"
                    disabled={uploading}
                    onClick={() => onUploadMissing(folderCheck.missing)}
                  >
                    {tn('project.uploadMissing', folderCheck.missing.length)}
                  </button>
                )}
              </>
            )}
          </Module>
        </div>
      )}

      {project && error == null && report && !busy && (
        <div className="mb-3 grid gap-3 sm:grid-cols-2">
          <Module
            tab={t('project.report')}
            quiet
            aux={
              <button type="button" className="btn btn-sm" onClick={onClearReport}>
                {t('common.close')}
              </button>
            }
          >
            <dl className="grid grid-cols-2 gap-x-4 gap-y-1 sm:grid-cols-4">
              <div>
                <dt className="lbl !mb-0">{t('project.foundFiles')}</dt>
                <dd className="mono text-[17px] font-semibold leading-none">
                  {report.found_files}
                </dd>
              </div>
              <div>
                <dt className="lbl !mb-0">{t('project.registered')}</dt>
                <dd className="mono text-[17px] font-semibold leading-none">{report.registered}</dd>
              </div>
              <div>
                <dt className="lbl !mb-0">{t('project.duplicates')}</dt>
                <dd className="mono text-[17px] font-semibold leading-none">{report.duplicates}</dd>
              </div>
              <div>
                <dt className="lbl !mb-0">{t('project.unsupported')}</dt>
                <dd className="mono text-[17px] font-semibold leading-none">
                  {report.unsupported}
                </dd>
              </div>
            </dl>
          </Module>
          {(report.failed?.length ?? 0) > 0 && (
            <WarnNotice title={tn('project.failedCount', report.failed?.length ?? 0)}>
              <ul className="mono max-h-32 list-inside list-disc space-y-0.5 overflow-auto text-2xs">
                {report.failed?.map((name, i) => (
                  <li key={i} className="break-all">
                    {name}
                  </li>
                ))}
              </ul>
              <p className="mt-1.5 text-xs">
                <b className="font-semibold">{t('errors.whatToDo')}</b>
                {t(failedFiles.length > 0 ? 'project.failedBodyRetry' : 'project.failedBody')}
              </p>
              {canEdit && failedFiles.length > 0 && (
                <button
                  type="button"
                  className="btn btn-primary btn-sm mt-2"
                  disabled={uploading}
                  onClick={() => onRetryFailed(failedFiles)}
                >
                  {tn('project.retryFailedFiles', failedFiles.length)}
                </button>
              )}
            </WarnNotice>
          )}
          {(report.already_present?.length ?? 0) > 0 && (
            <Module
              tab={tn('project.alreadyPresentCount', report.already_present?.length ?? 0)}
              quiet
            >
              <details className="text-xs">
                <summary className="cursor-pointer text-[color:var(--color-ink-2)]">
                  {t('project.alreadyPresentBody')}
                </summary>
                <ul className="mono mt-1 max-h-32 overflow-auto text-2xs">
                  {report.already_present?.map((name, i) => (
                    <li key={i} className="break-all">
                      {name}
                    </li>
                  ))}
                </ul>
              </details>
            </Module>
          )}
          {errorCount > 0 ? (
            <WarnNotice title={tn('project.skipCount', errorCount)}>
              <ul className="mono max-h-32 list-inside list-disc space-y-0.5 overflow-auto text-2xs">
                {report.errors.map((e, i) => (
                  <li key={i} className="break-all">
                    {cleanErrorPath(e)}
                  </li>
                ))}
              </ul>
              <p className="mt-1.5 text-xs">
                <b className="font-semibold">{t('errors.whatToDo')}</b>
                {t(project.archive_dir ? 'project.skippedBody' : 'project.skippedUploadBody')}
              </p>
            </WarnNotice>
          ) : (
            <Module tab={t('project.noErrors')} quiet>
              <p className="text-xs text-[color:var(--color-ink-2)]">{t('project.noErrorsBody')}</p>
            </Module>
          )}
        </div>
      )}
    </>
  )
}
