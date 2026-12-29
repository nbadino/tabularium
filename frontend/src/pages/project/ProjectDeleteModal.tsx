import { IconTrash } from '../../app/icons'
import { Field, Modal } from '../../app/ui'
import { tn, useI18n } from '../../i18n'
import type { Project } from '../../lib/types'

interface ProjectDeleteModalProps {
  project: Project
  pagesCount: number
  typedName: string
  onTypedNameChange: (value: string) => void
  deleting: boolean
  onConfirm: () => void
  onClose: () => void
}

export function ProjectDeleteModal({
  project,
  pagesCount,
  typedName,
  onTypedNameChange,
  deleting,
  onConfirm,
  onClose,
}: ProjectDeleteModalProps) {
  const { t } = useI18n()

  return (
    <Modal
      title={t('project.deleteModalTitle')}
      onClose={() => !deleting && onClose()}
      footer={
        <>
          <button type="button" onClick={onClose} disabled={deleting} className="btn">
            {t('common.cancel')}
          </button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={typedName !== project.name || deleting}
            className="btn btn-primary"
          >
            <IconTrash size={13} />
            {deleting ? t('project.deleting') : t('project.deleteForever')}
          </button>
        </>
      }
    >
      <div className="p-3">
        <p className="text-sm">{tn('project.deleteBody', pagesCount)}</p>
        {project.archive_dir && (
          <p className="mt-2 text-xs text-[color:var(--color-ink-2)]">
            {t('project.deleteBody2', { dir: project.archive_dir })}
          </p>
        )}
        <div className="mt-3">
          <Field
            label={t('project.typeName')}
            hint={t('project.typeNameHint', { name: project.name })}
          >
            <input
              autoFocus
              value={typedName}
              onChange={(e) => onTypedNameChange(e.target.value)}
              placeholder={project.name}
              className="fld"
            />
          </Field>
        </div>
      </div>
    </Modal>
  )
}
