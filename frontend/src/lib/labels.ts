/**
 * Annotation classes: pure logic, without React.
 *
 * A class has an **origin** (`public` when the base model already knows it, `custom` when it is a
 * token to teach) and a list of models that emit it natively. "Already known" is a property of
 * the class + model pair, not of the class in the abstract: `knownByModel` answers with respect
 * to the active model.
 *
 * The `builtin` classes (default schema) always stay; the custom ones are added and removed, and
 * are the only thing the PUT replaces.
 */
import type { LabelDef, LabelInput } from './types'

export type LabelKind = LabelDef['prompt_kind']

export const LABEL_KINDS: LabelKind[] = ['text', 'table', 'formula', 'picture', 'structure']

/** Types that make no sense without a recognition prompt. */
export const KINDS_REQUIRING_PROMPT: LabelKind[] = ['text', 'table', 'formula']

export function requiresPrompt(kind: LabelKind): boolean {
  return KINDS_REQUIRING_PROMPT.includes(kind)
}

export function isRemovable(label: LabelDef): boolean {
  return !label.builtin
}

/** Only the project's custom classes: those the PUT replaces. */
export function customsOf(labels: LabelDef[]): LabelDef[] {
  return labels.filter(isRemovable)
}

/**
 * Does the model `adapterId` already emit this class? Without an active model, "known" = known to
 * at least one supported model.
 */
export function knownByModel(label: LabelDef, adapterId?: string | null): boolean {
  if (!adapterId) return label.known_models.length > 0
  return label.known_models.includes(adapterId)
}

export function toInput(label: LabelDef): LabelInput {
  return {
    name: label.name,
    color: label.color,
    short: label.short,
    prompt_kind: label.prompt_kind,
    prompt: label.prompt,
    aliases: label.aliases ?? [],
  }
}

export function emptyDraft(): LabelInput {
  return { name: '', color: '#4a5560', short: '', prompt_kind: 'text', prompt: '', aliases: [] }
}

/** The synonyms as text (comma-separated) for a single input field. */
export function aliasesToText(aliases: string[]): string {
  return aliases.join(', ')
}

export function parseAliases(text: string): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of text.split(',')) {
    const token = raw.trim()
    if (!token || seen.has(token)) continue
    seen.add(token)
    out.push(token)
    if (out.length >= 20) break
  }
  return out
}

const NAME_RE = /^[A-Za-z][A-Za-z0-9 ._-]{0,39}$/
const COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/

/**
 * Light client-side check: returns a code (`name`, `color`, `short`, `prompt`, `duplicate`) or
 * `null`. The backend remains the source of truth; this only avoids the most obvious wasted trip.
 */
export function draftError(
  draft: LabelInput,
  existing: string[],
  editing?: string | null,
): string | null {
  const name = draft.name.trim()
  if (!NAME_RE.test(name)) return 'name'
  if (name !== editing && existing.includes(name)) return 'duplicate'
  if (!COLOR_RE.test(draft.color.trim())) return 'color'
  const short = draft.short.trim()
  if (short.length < 1 || short.length > 6) return 'short'
  if (requiresPrompt(draft.prompt_kind) && !draft.prompt.trim()) return 'prompt'
  return null
}
