/** One notice, one error and one "working" state, shared by the four steps of the Vast.ai panel. */
export interface Feedback {
  notify: (message: string | null) => void
  reportError?: (error: unknown) => void
  setBusy: (busy: boolean) => void
}
