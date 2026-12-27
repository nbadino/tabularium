import { useState } from 'react'
import { useI18n } from '../../i18n'
import { IconCopy } from '../icons'
import { useLiveAnnounce } from '../LiveAnnouncer'

/** A command to run elsewhere, with its copy button. */
export function CommandBox({ command }: { command: string }) {
  const { t } = useI18n()
  const announce = useLiveAnnounce()
  const [copied, setCopied] = useState(false)
  const copy = () => {
    navigator.clipboard
      ?.writeText(command)
      .then(() => {
        setCopied(true)
        announce(t('cloud.control.copied'))
        setTimeout(() => setCopied(false), 2000)
      })
      .catch(() => {})
  }
  return (
    <div className="mt-1.5 flex items-center gap-2 border border-[color:var(--color-rule-strong)] bg-[color:var(--color-fill)] p-2 font-mono text-[11px] text-[color:var(--color-ink)]">
      <code className="flex-1 overflow-x-auto">{command}</code>
      <button type="button" onClick={copy} className="btn btn-sm shrink-0">
        <IconCopy size={12} />
        {copied ? t('cloud.control.copied') : t('cloud.control.copy')}
      </button>
    </div>
  )
}
