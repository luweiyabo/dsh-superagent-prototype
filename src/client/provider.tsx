/** Shared panel React contexts, state polling, restart detection, and action runner hook. */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { ApiError, caller, usePoll, type ApiMessages, type Call, type HostStateView, type ProjectRow, type SetupView } from './api.ts'
import type { Route } from './route.ts'
import STYLES from './client.css?raw'
import { errorText, setupText, valueLabel, type T } from './text.ts'

export interface PanelContext {
  t: T
  call: Call
  navigate: (route: Route, replace?: boolean) => void
  back: () => void
  backLabel: string
  openSession: (sessionId: string) => Promise<void>
  notify: (text: string) => void
  restart: () => void
}
export interface PanelData {
  state: HostStateView | undefined
  error: Error | undefined
  reload: () => Promise<void>
  setup: SetupView | undefined
  /** Executor Sessions in an active turn, which a restart of `dsh-superagent` interrupts. */
  running: number
  /** Incremented each time dsh-superagent recovers from a restart so dependent views refetch. */
  restarts: number
  /** Host project registry records shown by the project switcher and management modal. */
  projects: ProjectRow[]
  /** Selected non-default project id; undefined or `default` uses the legacy default project routes. */
  selectedProjectId: string | undefined
  selectProject: (projectId: string | undefined) => void
}
const Panel = createContext<PanelContext | undefined>(undefined)
const PanelState = createContext<PanelData | undefined>(undefined)
export function usePanel(): PanelContext {
  const value = useContext(Panel)
  if (!value) throw new Error('dsh-superagent page rendered outside its panel')
  return value
}
export function usePanelData(): PanelData {
  const value = useContext(PanelState)
  if (!value) throw new Error('dsh-superagent page rendered outside its panel')
  return value
}
/** Wrap an async action with re-entrancy protection, busy state, optional reload, and error toast reporting. */
export function useAction<A extends unknown[]>(action: (...args: A) => Promise<unknown>,
  { reload }: { reload?: () => Promise<unknown> } = {}) {
  const { notify } = usePanel()
  const [busy, setBusy] = useState(false)
  const running = useRef(false)
  const run = async (...args: A): Promise<boolean> => {
    if (running.current) return false
    running.current = true
    setBusy(true)
    try { await action(...args); await reload?.(); return true }
    catch (failure) { notify(errorText(failure)); return false }
    finally { running.current = false; setBusy(false) }
  }
  return { run, busy }
}

const messages = (t: T): ApiMessages => ({
  offline: t('offline'), notRunning: t('hostNotRunning'), serverError: status => t('serverError', { status }),
    requestFailed: status => t('requestFailed', { status }),
  setup: problem => problem.values.output ? `${setupText(t, problem)}\n${problem.values.output}` : setupText(t, problem),
  // A refusal names a prompt part by its label.
  user: ({ code, values }) => t(`userError.${code}`, values.part ? { ...values, part: valueLabel(t, 'promptPart', values.part) } : values),
})
function Toast({ text, onDone, holdMs = 3000 }: { text: string; onDone: () => void; holdMs?: number }) {
  const done = useRef(onDone)
  done.current = onDone
  useEffect(() => { const timer = setTimeout(() => done.current(), holdMs + 1000); return () => clearTimeout(timer) }, [holdMs])
  return createPortal(<div className="dt-toast" role="status" style={{ ['--dt-toast-hold' as string]: `${holdMs}ms` }}>{text}</div>,
    document.body)
}
const stay = () => {}
const noSession = async () => {}
const PROJECT_KEY = 'dsh-superagent/project'
function storedProject(): string | undefined {
  try { return sessionStorage.getItem(PROJECT_KEY) ?? undefined } catch { return undefined }
}
function storeProject(projectId: string | undefined): void {
  try {
    if (projectId) sessionStorage.setItem(PROJECT_KEY, projectId)
    else sessionStorage.removeItem(PROJECT_KEY)
  } catch { /* Storage is optional in sandboxed pages. */ }
}
export function PanelProvider({ t, interval = 5000, openSession = noSession, navigate = stay, back = stay, backLabel = '', children }: {
  t: T; interval?: number; openSession?: (sessionId: string) => Promise<void>; navigate?: PanelContext['navigate']; back?: () => void
  backLabel?: string
  children: ReactNode
}) {
  // Read the current translator via ref so locale changes do not recreate `call` and restart polling.
  const copy = useRef(t)
  copy.current = t
  const [selectedProjectId, setSelectedProjectId] = useState<string | undefined>(storedProject)
  const selectedRef = useRef(selectedProjectId)
  selectedRef.current = selectedProjectId
  const call = useMemo(() => caller(() => messages(copy.current), () => selectedRef.current), [])
  const selectProject = useCallback((projectId: string | undefined) => {
    storeProject(projectId)
    setSelectedProjectId(projectId)
  }, [])
  const [toast, setToast] = useState<{ text: string; id: number }>()
  const notify = useCallback((text: string) => setToast({ text, id: Date.now() }), [])
  // Poll at 1s during a restart until the server goes down and answers again, or time out after 30s if the restart completed between polls.
  const [restarting, setRestarting] = useState<{ down: boolean }>()
  const [restarts, setRestarts] = useState(0)
  const restart = useCallback(() => setRestarting({ down: false }), [])
  const { data: state, error, reload } = usePoll(async () => {
    const hostState = await call('GET state')
    if (!selectedProjectId || selectedProjectId === 'default') return hostState
    const selected = (hostState.projects ?? []).find(project => project.id === selectedProjectId)
    if (!selected || selected.status === 'archived') {
      selectProject(undefined)
      return hostState
    }
    try {
      const projectState = await call('GET projects/:id/state', { id: selectedProjectId })
      return { ...hostState, ...projectState, projects: hostState.projects } satisfies HostStateView
    } catch (failure) {
      // The project may have been archived or deleted between the host state read and the project state read.
      if (failure instanceof ApiError && (failure.status === 404 || failure.status === 409)) {
        selectProject(undefined)
        return hostState
      }
      throw failure
    }
  }, [call, selectedProjectId, selectProject], restarting ? 1000 : interval)
  if (restarting && !!error !== restarting.down) {
    setRestarting(error ? { down: true } : undefined)
    if (!error) setRestarts(restarts + 1)
  }
  useEffect(() => {
    if (!restarting) return
    const timer = setTimeout(() => setRestarting(undefined), 30_000)
    return () => clearTimeout(timer)
  }, [restarting])
  const projects = state?.projects ?? []
  useEffect(() => {
    // Clear a stale stored project that no longer exists or is archived in the registry.
    if (state && selectedProjectId && !projects.some(project => project.id === selectedProjectId && project.status !== 'archived')) {
      selectProject(undefined)
    }
  }, [state, projects, selectedProjectId, selectProject])
  const context = useMemo(() => ({ t, call, navigate, back, backLabel, openSession, notify, restart }), [t, call, navigate, back, backLabel,
    openSession, notify, restart])
  const data = useMemo(() => ({ state, error, reload, setup: state?.setup, running: state?.load.running ?? 0, restarts,
    projects, selectedProjectId, selectProject }), [state, error, reload, restarts, projects, selectedProjectId, selectProject])
  return <Panel.Provider value={context}><PanelState.Provider value={data}>
    <style>{STYLES}</style>
    {children}
    {toast && <Toast key={toast.id} text={toast.text} onDone={() => setToast(undefined)} />}
  </PanelState.Provider></Panel.Provider>
}
