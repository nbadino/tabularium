/**
 * "Share" — management of access to the project, Drive style.
 *
 * The only surface where people are added, roles changed and ownership transferred. It reuses the
 * existing APIs (`members`, `member-candidates`, `owner`, `activity`); it does not introduce a
 * new permission model.
 *
 * Whoever is not the owner (nor an admin) sees the list read-only: the backend is the source of
 * truth, here only what would end in a 403 is disabled.
 */
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { Link } from 'react-router'
import { useI18n } from '../i18n'
import { apiDelete, apiGet, apiPost, apiPut } from '../lib/api'
import { avatarColor, initialsOf } from '../lib/avatar'
import type { ProjectMember } from '../lib/types'
import { ActivityFeed, type ProjectActivity } from './ActivityFeed'
import { useCanAdminister } from './auth'
import { useConfirm } from './confirm'
import { IconPlus, IconTrash } from './icons'
import { Badge, ErrorNotice, Field, Modal, Notice, Select, SkeletonLines, Tabs } from './ui'

type Role = 'owner' | 'editor' | 'viewer'

export function Avatar({
  name,
  id,
  size = 28,
}: {
  name: string
  id?: number | null
  size?: number
}) {
  return (
    <span
      aria-hidden="true"
      className="inline-flex shrink-0 items-center justify-center rounded-full font-semibold uppercase text-white"
      style={{
        backgroundColor: avatarColor(id ?? name),
        width: size,
        height: size,
        fontSize: Math.round(size * 0.4),
      }}
    >
      {initialsOf(name)}
    </span>
  )
}

export default function ShareDialog({
  projectId,
  projectName,
  canManage,
  onClose,
  onAccessChanged,
}: {
  projectId: number
  projectName: string
  canManage: boolean
  onClose: () => void
  onAccessChanged?: () => void
}) {
  const { t } = useI18n()
  const isAdmin = useCanAdminister()
  const confirm = useConfirm()
  const [members, setMembers] = useState<ProjectMember[]>([])
  const [candidates, setCandidates] = useState<ProjectMember[]>([])
  const [activity, setActivity] = useState<ProjectActivity[]>([])
  const [query, setQuery] = useState('')
  const [pickerOpen, setPickerOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [loading, setLoading] = useState(true)
  const [selected, setSelected] = useState<ProjectMember | null>(null)
  const [newRole, setNewRole] = useState<'editor' | 'viewer'>('viewer')
  const [notice, setNotice] = useState<string | null>(null)
  const [error, setError] = useState<unknown>(null)
  const [tab, setTab] = useState<'people' | 'activity'>('people')
  const [activeCandidate, setActiveCandidate] = useState(0)
  const searchRef = useRef<HTMLInputElement>(null)
  const searchId = useId()
  const candidateListId = useId()

  const load = async () => {
    setMembers(sortMembers(await apiGet<ProjectMember[]>(`/projects/${projectId}/members`)))
    void refreshActivity()
    if (canManage) {
      setCandidates(await apiGet<ProjectMember[]>(`/projects/${projectId}/member-candidates`))
    } else {
      setCandidates([])
      setSelected(null)
      setPickerOpen(false)
    }
  }

  useEffect(() => {
    // It reloads only when the project changes: `load` changes at every render and putting it in
    // the dependencies would reopen the request in a loop.
    setLoading(true)
    void load()
      .catch(setError)
      .finally(() => setLoading(false))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, canManage])

  const owner = members.find((m) => m.role === 'owner') ?? null

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return candidates
    return candidates.filter(
      (c) => c.username.toLowerCase().includes(q) || (c.email ?? '').toLowerCase().includes(q),
    )
  }, [candidates, query])

  const visibleCandidates = useMemo(() => filtered.slice(0, 12), [filtered])
  const activeCandidateIndex =
    visibleCandidates.length > 0 ? Math.min(activeCandidate, visibleCandidates.length - 1) : -1
  const activeCandidateOptionId =
    pickerOpen && activeCandidateIndex >= 0
      ? `${candidateListId}-${visibleCandidates[activeCandidateIndex].user_id}`
      : undefined

  const selectCandidate = (candidate: ProjectMember) => {
    setSelected(candidate)
    setQuery(candidate.username)
    setPickerOpen(false)
    setNotice(null)
  }

  const addMember = async () => {
    const candidate = selected
    if (!candidate || !canManage || busy) return
    setBusy(true)
    setError(null)
    try {
      await apiPut<ProjectMember>(`/projects/${projectId}/members/${candidate.user_id}`, {
        user_id: candidate.user_id,
        role: newRole,
      })
      setQuery('')
      setSelected(null)
      setPickerOpen(false)
      setNotice(t('team.accessAdded', { name: candidate.username }))
      await load()
      onAccessChanged?.()
    } catch (e) {
      setError(e)
    } finally {
      setBusy(false)
    }
  }

  const updateRole = async (member: ProjectMember, role: Exclude<Role, 'owner'>) => {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      await apiPut<ProjectMember>(`/projects/${projectId}/members/${member.user_id}`, {
        user_id: member.user_id,
        role,
      })
      setMembers((cur) => cur.map((m) => (m.user_id === member.user_id ? { ...m, role } : m)))
      void refreshActivity()
    } catch (e) {
      setError(e)
    } finally {
      setBusy(false)
    }
  }

  const removeMember = async (member: ProjectMember) => {
    if (busy) return
    const ok = await confirm({
      title: t('share.removeTitle'),
      message: t('share.removeConfirm', { name: member.username }),
    })
    if (!ok) return
    setError(null)
    setBusy(true)
    try {
      await apiDelete(`/projects/${projectId}/members/${member.user_id}`)
      setMembers((cur) => cur.filter((m) => m.user_id !== member.user_id))
      if (canManage)
        setCandidates((cur) =>
          [...cur, member].sort((a, b) => a.username.localeCompare(b.username)),
        )
      void refreshActivity()
      onAccessChanged?.()
    } catch (e) {
      setError(e)
    } finally {
      setBusy(false)
    }
  }

  const transferOwner = async (member: ProjectMember) => {
    const ok = await confirm({
      title: t('project.transferOwnerTitle'),
      message: t('project.transferOwnerConfirm'),
    })
    if (!ok) return
    setError(null)
    setBusy(true)
    try {
      await apiPost<ProjectMember>(`/projects/${projectId}/owner`, { user_id: member.user_id })
      onAccessChanged?.()
      await load()
    } catch (e) {
      setError(e)
    } finally {
      setBusy(false)
    }
  }

  const refreshActivity = async () => {
    try {
      setActivity(
        (await apiGet<{ items: ProjectActivity[] }>(`/projects/${projectId}/activity?limit=15`))
          .items,
      )
    } catch {
      // The activity is informative: it must not block a change that has already succeeded.
    }
  }

  const peoplePanel = (
    <>
      {canManage && (
        <div
          className="relative mb-3"
          onBlur={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setPickerOpen(false)
          }}
        >
          <div className="flex items-center gap-2">
            <label htmlFor={searchId} className="lbl !mb-0 shrink-0">
              {t('share.addPeople')}
            </label>
            <input
              id={searchId}
              ref={searchRef}
              value={query}
              onChange={(e) => {
                setQuery(e.target.value)
                setSelected(null)
                setActiveCandidate(0)
                setPickerOpen(true)
              }}
              onFocus={() => setPickerOpen(true)}
              onKeyDown={(e) => {
                if (e.key === 'ArrowDown') {
                  e.preventDefault()
                  if (!pickerOpen) {
                    setPickerOpen(true)
                    setActiveCandidate(0)
                  } else if (visibleCandidates.length > 0) {
                    setActiveCandidate((activeCandidateIndex + 1) % visibleCandidates.length)
                  }
                } else if (e.key === 'ArrowUp') {
                  e.preventDefault()
                  if (!pickerOpen) {
                    setPickerOpen(true)
                    setActiveCandidate(Math.max(0, visibleCandidates.length - 1))
                  } else if (visibleCandidates.length > 0) {
                    setActiveCandidate(
                      (activeCandidateIndex - 1 + visibleCandidates.length) %
                        visibleCandidates.length,
                    )
                  }
                } else if (e.key === 'Home' && pickerOpen && visibleCandidates.length > 0) {
                  e.preventDefault()
                  setActiveCandidate(0)
                } else if (e.key === 'End' && pickerOpen && visibleCandidates.length > 0) {
                  e.preventDefault()
                  setActiveCandidate(visibleCandidates.length - 1)
                } else if (e.key === 'Enter' && pickerOpen && activeCandidateIndex >= 0) {
                  e.preventDefault()
                  selectCandidate(visibleCandidates[activeCandidateIndex])
                } else if (e.key === 'Escape' && pickerOpen) {
                  e.preventDefault()
                  e.stopPropagation()
                  setPickerOpen(false)
                }
              }}
              role="combobox"
              aria-autocomplete="list"
              aria-expanded={pickerOpen}
              aria-controls={candidateListId}
              aria-activedescendant={activeCandidateOptionId}
              placeholder={t('share.addPlaceholder')}
              className="fld"
              disabled={busy || loading}
            />
          </div>
          {pickerOpen && (
            <div
              id={candidateListId}
              role="listbox"
              aria-label={t('share.addPeople')}
              className="absolute left-0 right-0 top-full z-20 mt-1 max-h-56 overflow-auto border border-[color:var(--color-rule-strong)] bg-[color:var(--color-sheet)] shadow-lg"
            >
              {visibleCandidates.map((candidate, index) => (
                <button
                  key={candidate.user_id}
                  id={`${candidateListId}-${candidate.user_id}`}
                  type="button"
                  role="option"
                  aria-selected={index === activeCandidateIndex}
                  tabIndex={-1}
                  disabled={busy}
                  // `onMouseDown` fires before the blur that would close the menu.
                  onMouseDown={(e) => e.preventDefault()}
                  onMouseMove={() => index !== activeCandidateIndex && setActiveCandidate(index)}
                  onClick={() => selectCandidate(candidate)}
                  className={`flex w-full items-center gap-2 px-3 py-1.5 text-left text-[12px] disabled:opacity-50 ${
                    index === activeCandidateIndex
                      ? 'bg-[color:var(--color-sig-wash)]'
                      : 'hover:bg-[color:var(--color-fill)]'
                  }`}
                >
                  <Avatar name={candidate.username} id={candidate.user_id} size={22} />
                  <span className="min-w-0 truncate font-semibold">{candidate.username}</span>
                  {candidate.email && (
                    <span className="min-w-0 truncate text-[11px] text-[color:var(--color-ink-3)]">
                      {candidate.email}
                    </span>
                  )}
                  <IconPlus size={11} className="ml-auto shrink-0" />
                </button>
              ))}
              {!visibleCandidates.length && (
                <p className="px-3 py-2 text-[12px] text-[color:var(--color-ink-3)]">
                  {candidates.length ? t('share.noMatches') : t('share.noCandidates')}
                </p>
              )}
            </div>
          )}
          <div className="mt-3 flex flex-wrap items-end gap-2">
            <div className="min-w-0 flex-1">
              <Field
                label={t('team.newRole')}
                hint={t(newRole === 'editor' ? 'team.editorHelp' : 'team.viewerHelp')}
              >
                <Select
                  ariaLabel={t('team.newRole')}
                  value={newRole}
                  disabled={busy}
                  onChange={(v) => setNewRole(v as 'editor' | 'viewer')}
                  options={[
                    { value: 'viewer', label: t('share.roleViewer') },
                    { value: 'editor', label: t('share.roleEditor') },
                  ]}
                />
              </Field>
            </div>
            <button
              type="button"
              className="btn btn-primary"
              disabled={!selected || busy || loading}
              onClick={() => void addMember()}
            >
              {t('team.addToProject')}
            </button>
          </div>
          {!loading && !candidates.length && (
            <p className="mt-2 text-[13px] text-[color:var(--color-ink-2)]">
              {members.length <= 1 ? t('share.noOtherUsers') : t('share.noCandidates')}{' '}
              {isAdmin ? (
                <Link
                  to="/users"
                  onClick={onClose}
                  className="font-semibold underline underline-offset-2"
                >
                  {t('share.manageUsersLink')}
                </Link>
              ) : (
                t('team.newAccountHint')
              )}
            </p>
          )}
        </div>
      )}

      <p className="lbl">{t('share.whoHasAccess')}</p>
      {loading && <SkeletonLines lines={4} label={t('common.loading')} />}
      <div className="divide-y divide-[color:var(--color-rule)] border-y border-[color:var(--color-rule)]">
        {members.map((member) => (
          <div key={member.user_id} className="flex flex-wrap items-center gap-2 py-2 text-[12px]">
            <Avatar name={member.username} id={member.user_id} size={30} />
            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                <span className="truncate font-semibold" title={member.username}>
                  {member.username}
                </span>
                {!member.active && <Badge tone="warn">{t('share.inactive')}</Badge>}
              </div>
              {member.email && (
                <span className="mono block truncate text-[11px] text-[color:var(--color-ink-3)]">
                  {member.email}
                </span>
              )}
            </div>
            <div className="ml-auto flex items-center gap-2">
              {member.role === 'owner' || !canManage ? (
                <span className="text-[12px] font-medium text-[color:var(--color-ink-2)]">
                  {t(
                    member.role === 'owner'
                      ? 'share.roleOwner'
                      : member.role === 'editor'
                        ? 'share.roleEditor'
                        : 'share.roleViewer',
                  )}
                </span>
              ) : (
                <>
                  <Select
                    className="fld w-auto min-w-[8rem]"
                    value={member.role}
                    options={[
                      { value: 'editor', label: t('share.roleEditor') },
                      { value: 'viewer', label: t('share.roleViewer') },
                    ]}
                    disabled={busy}
                    onChange={(v) => void updateRole(member, v as 'editor' | 'viewer')}
                    ariaLabel={t('project.memberRoleFor', { name: member.username })}
                  />
                  {member.role === 'editor' && (
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={busy}
                      onClick={() => void transferOwner(member)}
                      title={t('project.transferOwner')}
                    >
                      {t('share.makeOwner')}
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={busy}
                    onClick={() => void removeMember(member)}
                    aria-label={t('share.removeFor', { name: member.username })}
                    title={t('project.removeMember')}
                  >
                    <IconTrash size={11} />
                    <span>{t('common.delete')}</span>
                  </button>
                </>
              )}
            </div>
          </div>
        ))}
        {!loading && !members.length && (
          <p className="py-2 text-[12px] text-[color:var(--color-ink-2)]">
            {t('project.noMembers')}
          </p>
        )}
      </div>
      {owner && (
        <p className="mt-2 text-[11px] text-[color:var(--color-ink-3)]">
          {t('share.ownerHint', { name: owner.username })}
        </p>
      )}
    </>
  )

  return (
    <Modal title={t('share.title', { name: projectName })} wide onClose={onClose}>
      <Tabs
        value={tab}
        onChange={setTab}
        ariaLabel={t('share.title', { name: projectName })}
        between={
          <>
            {error != null && (
              <div className="p-3">
                <ErrorNotice error={error} onDismiss={() => setError(null)} />
              </div>
            )}
            {notice && (
              <div className="px-3 pt-3">
                <Notice tone="ok">{notice}</Notice>
              </div>
            )}
            <p className="px-3 pt-3 text-[13px] text-[color:var(--color-ink-2)]">
              {t(canManage ? 'team.sharingHint' : 'team.sharingReadOnly')}
            </p>
          </>
        }
        items={[
          {
            value: 'people',
            label: t('share.tabPeople', { n: members.length }),
            panel: peoplePanel,
          },
          {
            value: 'activity',
            label: t('share.tabActivity'),
            panel: <ActivityFeed items={activity} projectId={projectId} />,
          },
        ]}
      />
    </Modal>
  )
}

function sortMembers(members: ProjectMember[]): ProjectMember[] {
  const rank: Record<Role, number> = { owner: 0, editor: 1, viewer: 2 }
  return [...members].sort(
    (a, b) => rank[a.role] - rank[b.role] || a.username.localeCompare(b.username),
  )
}
