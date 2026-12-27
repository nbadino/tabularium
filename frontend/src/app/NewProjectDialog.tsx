/** Names a project and creates it; files already chosen on the home travel to its page. */

import type { SubmitEvent } from 'react'
import { useState } from 'react'
import { useNavigate } from 'react-router'
import { tn, useI18n } from '../i18n'
import { ApiError, apiPost } from '../lib/api'
import type { Project } from '../lib/types'
import { writeActiveProject } from './activeProject'
import { useCanAdminister } from './auth'
import { FolderPicker } from './FolderPicker'
import { IconPlus } from './icons'
import { leaveUpload, suggestedProjectName } from './pendingUpload'
import { ErrorNotice, Field, Modal, Select } from './ui'

export function NewProjectDialog({ files, onClose }: { files: File[]; onClose: () => void }) {
  const { t } = useI18n()
  const navigate = useNavigate()
  const [source, setSource] = useState<'upload' | 'server'>('upload')
  const [name, setName] = useState(() => suggestedProjectName(files))
  const [archiveDir, setArchiveDir] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const [dirTouched, setDirTouched] = useState(false)
  const [picking, setPicking] = useState(false)
  const [nativePicking, setNativePicking] = useState(false)
  // Browsing shows the server's filesystem: administrators only.
  const canBrowse = useCanAdminister()

  // A chosen path (from the system window or the web browser) counts as typed: it fills the field
  // and, when the name is empty, derives it from the folder.
  const applyPath = (path: string) => {
    setArchiveDir(path)
    setDirTouched(true)
    if (!name.trim()) setName(path.split(/[\\/]/).filter(Boolean).pop() ?? '')
  }

  // Absolute POSIX or Windows path; null = empty field (`required` covers it).
  const dirError = (() => {
    const v = archiveDir.trim()
    if (!v) return null
    if (/^\//.test(v) || /^[A-Za-z]:[\\/]/.test(v)) return null
    return t('projects.dirError')
  })()

  const close = () => {
    if (!busy) onClose()
  }

  const create = async (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault()
    setDirTouched(true)
    if (!name.trim() || (source === 'server' && (!archiveDir.trim() || dirError))) return
    setBusy(true)
    setError(null)
    try {
      const project = await apiPost<Project>('/projects', {
        name: name.trim(),
        archive_dir: source === 'server' ? archiveDir.trim() : null,
      })
      writeActiveProject(project.id)
      leaveUpload(project.id, files)
      navigate(`/projects/${project.id}`)
    } catch (err) {
      setError(err)
    } finally {
      setBusy(false)
    }
  }

  // A single "Browse" button: it opens the system window on the backend's machine, which is the
  // user's when the server runs locally. When the window cannot appear (headless or remote
  // server) the API answers 501: we fall back to web browsing of the filesystem, without a second
  // button to explain.
  const pickNative = async () => {
    setNativePicking(true)
    setError(null)
    try {
      const start = archiveDir.trim()
      const out = await apiPost<{ path: string | null }>(
        `/system/fs/pick${start ? `?start=${encodeURIComponent(start)}` : ''}`,
      )
      if (out.path) applyPath(out.path)
    } catch (err) {
      if (err instanceof ApiError && err.status === 501) setPicking(true)
      else setError(err)
    } finally {
      setNativePicking(false)
    }
  }

  return (
    <Modal title={t('projects.new')} onClose={close}>
      <div className="p-4">
        {error != null && (
          <div className="mb-3">
            <ErrorNotice error={error} onDismiss={() => setError(null)} />
          </div>
        )}
        <p className="mb-3 text-[13px] text-[color:var(--color-ink-2)]">
          {files.length > 0 ? tn('projects.filesChosen', files.length) : t('workflow.createHint')}
        </p>
        <form onSubmit={create}>
          <div className="grid gap-3">
            <Field label={t('projects.name')}>
              <input
                data-autofocus
                value={name}
                onChange={(e) => setName(e.target.value)}
                required
                placeholder={t('projects.namePlaceholder')}
                className="fld"
              />
            </Field>
            {files.length === 0 && (
              <Field label={t('workflow.importSource')}>
                <Select
                  className="fld mb-3"
                  ariaLabel={t('workflow.importSource')}
                  value={source}
                  onChange={(v) => setSource(v as 'upload' | 'server')}
                  options={[
                    { value: 'upload', label: t('workflow.fromComputer') },
                    ...(canBrowse ? [{ value: 'server', label: t('workflow.fromServer') }] : []),
                  ]}
                />
              </Field>
            )}
            {source === 'server' && (
              <Field
                label={t('projects.archiveDir')}
                error={dirTouched && dirError ? dirError : null}
              >
                {(fieldProps) => (
                  <div>
                    <div className="flex gap-2">
                      <input
                        {...fieldProps}
                        value={archiveDir}
                        onChange={(e) => setArchiveDir(e.target.value)}
                        onBlur={() => setDirTouched(true)}
                        required
                        placeholder={t('projects.archiveDirPlaceholder')}
                        className="fld fld-mono"
                      />
                      {canBrowse && (
                        <button
                          type="button"
                          className="btn shrink-0"
                          disabled={nativePicking}
                          onClick={() => void pickNative()}
                        >
                          {t('projects.picker.open')}
                        </button>
                      )}
                    </div>
                    {nativePicking && (
                      <span
                        role="status"
                        className="mt-1 block text-[11px] text-[color:var(--color-ink-2)]"
                      >
                        {t('projects.picker.nativeWaiting')}
                      </span>
                    )}
                  </div>
                )}
              </Field>
            )}
          </div>
          <button type="submit" disabled={busy || !name.trim()} className="btn btn-primary mt-3">
            <IconPlus size={13} />
            {busy ? t('projects.creating') : t('projects.create')}
          </button>
          <button type="button" className="btn ml-2" disabled={busy} onClick={close}>
            {t('common.cancel')}
          </button>
        </form>
        {picking && (
          <FolderPicker
            start={archiveDir}
            onClose={() => setPicking(false)}
            onPick={(path) => {
              applyPath(path)
              setPicking(false)
            }}
          />
        )}
      </div>
    </Modal>
  )
}
