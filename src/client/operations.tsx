/** Operations & governance panel: context budget/epochs, workspaces, session transcripts, watchdog, cleanup, backups, security, notifications, metrics, intake and manual domain input. */
import { useCallback, useEffect, useState, type ReactNode } from 'react'
import type { ApiResponse, ProjectRow } from './api.ts'
import { Button, Icon, Input, Modal, Tag } from './controls.tsx'
import { usePanel, usePanelData } from './provider.tsx'
import { settingsRoute } from './route.ts'
import { errorText } from './text.ts'
import { Hint, Section } from './widgets.tsx'

type Loaded = {
  context: ApiResponse<'GET context'>
  workspaces: ApiResponse<'GET workspaces'>
  watchdog: ApiResponse<'GET watchdog'>
  metrics: ApiResponse<'GET metrics'>
  ops: ApiResponse<'GET ops'>
  sessions: ApiResponse<'GET sessions'>
  security: ApiResponse<'GET security'>
  notifications: ApiResponse<'GET notifications'>
  cleanup: ApiResponse<'GET cleanup'>
  intake: ApiResponse<'GET intake'>
  manualMessages: ApiResponse<'GET manual/messages'>
  github: ApiResponse<'GET github/diagnostics'> | { error: string }
  cleanupReport?: ApiResponse<'POST cleanup/run'>
  transcript?: ApiResponse<'GET sessions/:id/transcript'>
  transcriptId?: string
}

function Json({ value }: { value: unknown }) {
  return <pre className="dt-mono" style={{ whiteSpace: 'pre-wrap', maxHeight: 220, overflow: 'auto', margin: 0, fontSize: 12 }}>
    {JSON.stringify(value, null, 2)}
  </pre>
}
function Row({ children }: { children: ReactNode }) {
  return <div className="dt-row-meta dt-row-buttons" style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>{children}</div>
}

/** Small button that opens a read-only transcript fallback for a Session. */
export function TranscriptButton({ sessionId, label, variant = 'ghost' }: { sessionId: string; label?: string;
  variant?: 'ghost' | 'outline' }) {
  const { t, call, notify } = usePanel()
  const [view, setView] = useState<ApiResponse<'GET sessions/:id/transcript'> | undefined>()
  const [open, setOpen] = useState(false)
  const load = () => {
    setOpen(true); setView(undefined)
    call('GET sessions/:id/transcript', { id: sessionId, query: { limit: 200 } }).then(setView, error => { setOpen(false); notify(errorText(error)) })
  }
  return <>
    <Button variant={variant} size="sm" icon={<Icon name="message" size={14} />} onClick={load}>{label ?? t('operationsTranscript')}</Button>
    <Modal open={open} onClose={() => setOpen(false)} title={`${t('operationsTranscript')} · ${sessionId}`} closeLabel={t('close')}
      footer={<Button variant="primary" onClick={() => setOpen(false)}>{t('close')}</Button>}>
      {!view ? <Hint>{t('loading')}</Hint> : <Json value={view} />}
    </Modal>
  </>
}

interface ProjectEditDraft {
  name: string
  rootPath: string
  repository: string
  maxWorkers: string
  weight: string
}

function projectStatusTone(status: ProjectRow['status']): 'success' | 'warning' | 'quiet' {
  return status === 'active' ? 'success' : status === 'paused' ? 'warning' : 'quiet'
}

function ProjectsPanel({ onClose }: { onClose: () => void }) {
  const { t, call, notify, openSession, navigate } = usePanel()
  const { projects, selectedProjectId, selectProject, reload } = usePanelData()
  const [name, setName] = useState('')
  const [rootPath, setRootPath] = useState('')
  const [repository, setRepository] = useState('')
  const [busy, setBusy] = useState(false)
  const [editingId, setEditingId] = useState<string>()
  const [edit, setEdit] = useState<ProjectEditDraft>()
  const run = async (work: () => Promise<unknown>) => {
    if (busy) return
    setBusy(true)
    try { await work(); await reload() }
    catch (error) { notify(errorText(error)) }
    finally { setBusy(false) }
  }
  const create = () => run(async () => {
    const trimmedRepository = repository.trim()
    const trimmedName = name.trim()
    const created = await call('POST projects', { body: { name: trimmedName, rootPath: rootPath.trim(),
      ...(trimmedRepository ? { repository: trimmedRepository } : {}) } })
    setName(''); setRootPath(''); setRepository('')
    if (created?.id) selectProject(created.id)
    notify(t('projectCreated', { name: created?.name ?? trimmedName }))
  })
  const action = (id: string, kind: 'pause' | 'resume' | 'archive' | 'restore') =>
    run(() => call('POST projects/:id/action', { id, body: { action: kind } }))
  const openMain = (id: string) => run(async () => {
    const opened = await call('POST projects/:id/action', { id, body: { action: 'open-main-session' } })
    if (opened.sessionId) await openSession(opened.sessionId)
  })
  const configureSources = (project: ProjectRow) => {
    selectProject(project.id)
    navigate(settingsRoute('source'))
    onClose()
  }
  const startEdit = (project: ProjectRow) => {
    setEditingId(project.id)
    setEdit({
      name: project.name,
      rootPath: project.rootPath ?? '',
      repository: project.repository ?? '',
      maxWorkers: project.maxWorkers === undefined ? '' : String(project.maxWorkers),
      weight: project.weight === undefined ? '' : String(project.weight),
    })
  }
  const cancelEdit = () => { setEditingId(undefined); setEdit(undefined) }
  const saveEdit = (project: ProjectRow) => run(async () => {
    if (!edit) return
    const savedName = edit.name.trim()
    await call('PATCH projects/:id', { id: project.id, body: {
      name: savedName,
      rootPath: edit.rootPath.trim(),
      repository: edit.repository.trim() || null,
      maxWorkers: edit.maxWorkers.trim() ? Number(edit.maxWorkers) : null,
      weight: edit.weight.trim() ? Number(edit.weight) : null,
    } })
    cancelEdit()
    notify(t('projectUpdated', { name: savedName }))
  })
  const remove = (id: string) => run(() => call('DELETE projects/:id', { id }))
  return <div className="dt-projects-body">
    <section className="dt-project-section">
      <div className="dt-project-section-head">
        <h3 className="dt-project-section-title">{t('projectNew')}</h3>
        <Hint>{t('projectCreateHint')}</Hint>
      </div>
      <form className="dt-projects-create" onSubmit={event => { event.preventDefault(); void create() }}>
        <label className="dt-field">
          <span className="dt-field-label">{t('projectName')}</span>
          <Input aria-label={t('projectName')} value={name} onChange={event => setName(event.target.value)}
            placeholder={t('projectNamePlaceholder')} />
        </label>
        <label className="dt-field">
          <span className="dt-field-label">{t('projectRootPath')}</span>
          <Input aria-label={t('projectRootPath')} value={rootPath} onChange={event => setRootPath(event.target.value)}
            placeholder={t('projectRootPlaceholder')} />
        </label>
        <label className="dt-field">
          <span className="dt-field-label">{t('projectRepository')}</span>
          <Input aria-label={t('projectRepository')} value={repository} onChange={event => setRepository(event.target.value)}
            placeholder={t('projectRepositoryPlaceholder')} />
        </label>
        <Button type="submit" variant="primary" size="md" icon={<Icon name="plus" size={14} />}
          disabled={busy || !name.trim() || !rootPath.trim()}>{t('projectCreate')}</Button>
      </form>
      <Hint>{t('projectRootHint')}</Hint>
    </section>
    <section className="dt-project-section">
      <div className="dt-project-section-head">
        <h3 className="dt-project-section-title">{t('projectExisting')}</h3>
        <span className="dt-count">{projects.length}</span>
      </div>
      <ul className="dt-list dt-projects-list">{projects.map(project => {
        const editing = editingId === project.id && edit !== undefined
        const current = project.id === selectedProjectId
        return <li key={project.id} className="dt-row dt-project-card" data-current={current || undefined}>
          <div className="dt-project-head">
            <h4 className="dt-project-name">{project.name}</h4>
            <Tag tone={projectStatusTone(project.status)}>{t(`projectStatus.${project.status}`)}</Tag>
            {current && <Tag tone="info">{t('projectCurrent')}</Tag>}
          </div>
          <dl className="dt-project-meta">
            <div>
              <dt>{t('projectIdLabel')}</dt>
              <dd className="dt-mono">{project.id}</dd>
            </div>
            <div>
              <dt>{t('projectDirectoryLabel')}</dt>
              <dd className="dt-mono">{project.rootPath ?? t('projectNoRootPath')}</dd>
            </div>
            <div>
              <dt>{t('projectRepositoryLabel')}</dt>
              <dd className={project.repository ? 'dt-mono' : 'dt-project-unset'}>{project.repository ?? t('projectNoRepository')}</dd>
            </div>
            {project.maxWorkers !== undefined && <div>
              <dt>{t('projectMaxWorkers')}</dt>
              <dd>{project.maxWorkers}</dd>
            </div>}
            {project.weight !== undefined && <div>
              <dt>{t('projectWeight')}</dt>
              <dd>{project.weight}</dd>
            </div>}
          </dl>
          {editing && <form className="dt-project-edit" onSubmit={event => { event.preventDefault(); void saveEdit(project) }}>
            <div className="dt-project-edit-grid">
              <label className="dt-field">
                <span className="dt-field-label">{t('projectName')}</span>
                <Input aria-label={t('projectName')} value={edit.name}
                  onChange={event => setEdit({ ...edit, name: event.target.value })} />
              </label>
              <label className="dt-field">
                <span className="dt-field-label">{t('projectRootPath')}</span>
                <Input aria-label={t('projectRootPath')} value={edit.rootPath}
                  onChange={event => setEdit({ ...edit, rootPath: event.target.value })} />
              </label>
              <label className="dt-field">
                <span className="dt-field-label">{t('projectRepository')}</span>
                <Input aria-label={t('projectRepository')} value={edit.repository} placeholder={t('projectRepositoryPlaceholder')}
                  onChange={event => setEdit({ ...edit, repository: event.target.value })} />
              </label>
              <label className="dt-field">
                <span className="dt-field-label">{t('projectMaxWorkers')}</span>
                <Input type="number" min={1} aria-label={t('projectMaxWorkers')} value={edit.maxWorkers}
                  placeholder={t('projectOptional')} onChange={event => setEdit({ ...edit, maxWorkers: event.target.value })} />
              </label>
              <label className="dt-field">
                <span className="dt-field-label">{t('projectWeight')}</span>
                <Input type="number" min={1} aria-label={t('projectWeight')} value={edit.weight}
                  placeholder={t('projectOptional')} onChange={event => setEdit({ ...edit, weight: event.target.value })} />
              </label>
            </div>
            <div className="dt-project-edit-actions">
              <Button type="submit" variant="primary" size="sm" disabled={busy || !edit.name.trim() || !edit.rootPath.trim()}>
                {t('projectSave')}</Button>
              <Button variant="ghost" size="sm" onClick={cancelEdit}>{t('projectCancel')}</Button>
            </div>
          </form>}
          <div className="dt-project-actions">
            <div className="dt-project-actions-main">
              <Button variant="outline" size="sm" disabled={project.status === 'archived'}
                onClick={() => selectProject(project.id)}>{current ? t('projectCurrent') : t('projectSelect')}</Button>
              <Button variant="outline" size="sm" icon={<Icon name="session" size={14} />}
                disabled={project.status === 'archived' || busy}
                onClick={() => { void openMain(project.id) }}>{t('projectOpenSession')}</Button>
              <Button variant="outline" size="sm" icon={<Icon name="edit" size={14} />}
                disabled={project.status === 'archived' || busy}
                onClick={() => { if (editing) cancelEdit(); else startEdit(project) }}>{t('projectEdit')}</Button>
              <Button variant="ghost" size="sm" icon={<Icon name="settings" size={14} />}
                disabled={project.status === 'archived'}
                onClick={() => configureSources(project)}>{t('projectConfigureSources')}</Button>
            </div>
            <div className="dt-project-actions-life">
              {project.status === 'active' && <Button variant="ghost" size="sm" disabled={busy}
                onClick={() => { void action(project.id, 'pause') }}>{t('projectPause')}</Button>}
              {project.status === 'paused' && <Button variant="ghost" size="sm" disabled={busy}
                onClick={() => { void action(project.id, 'resume') }}>{t('projectResume')}</Button>}
              {project.status !== 'archived' && <Button variant="ghost" size="sm" disabled={busy}
                onClick={() => { void action(project.id, 'archive') }}>{t('projectArchive')}</Button>}
              {project.status === 'archived' && <Button variant="ghost" size="sm" disabled={busy}
                onClick={() => { void action(project.id, 'restore') }}>{t('projectRestore')}</Button>}
              {project.status !== 'active' && <Button variant="ghost" size="sm" className="dt-project-delete" disabled={busy}
                onClick={() => { void remove(project.id) }}>{t('projectDelete')}</Button>}
            </div>
          </div>
        </li>
      })}</ul>
      <Hint>{t('projectSourcesHint')}</Hint>
    </section>
  </div>
}

/** Header project selector and modal listing host projects with create, edit, source configuration and lifecycle actions. */
export function ProjectSwitcher() {
  const { t } = usePanel()
  const { projects, selectedProjectId, selectProject } = usePanelData()
  const [open, setOpen] = useState(false)
  const selectable = projects.filter(project => project.status !== 'archived')
  return <>
    {selectable.length > 0 && <select aria-label={t('projectSelector')} className="dt-select" value={selectedProjectId ?? ''}
      onChange={event => selectProject(event.target.value || undefined)}>
      <option value="">{t('projectSelector')}</option>
      {selectable.map(project => <option key={project.id} value={project.id}>{project.name} · {t(`projectStatus.${project.status}`)}</option>)}
    </select>}
    <Button variant="outline" size="sm" icon={<Icon name="folder" size={14} />} onClick={() => setOpen(true)}>{t('projects')}</Button>
    <Modal className="dt-projects-modal" open={open} onClose={() => setOpen(false)} title={t('projects')}
      description={t('projectsHint')} closeLabel={t('close')} footer={<Button variant="primary" onClick={() => setOpen(false)}>{t('close')}</Button>}>
      <ProjectsPanel onClose={() => setOpen(false)} />
    </Modal>
  </>
}

/** Modal exposing the runtime governance and operational APIs from the panel header. */
export function OperationsModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { t, call, notify, openSession } = usePanel()
  const [data, setData] = useState<Loaded>()
  const [busy, setBusy] = useState(false)
  const [workspaceName, setWorkspaceName] = useState('')
  const [manualText, setManualText] = useState('')
  const [manualActor, setManualActor] = useState('local-operator')
  const load = useCallback(async () => {
    setBusy(true)
    try {
      const [context, workspaces, watchdog, metrics, ops, sessions, security, notifications, cleanup, intake, manualMessages, github] =
        await Promise.all([
          call('GET context'), call('GET workspaces'), call('GET watchdog'), call('GET metrics'), call('GET ops'), call('GET sessions'),
          call('GET security'), call('GET notifications'), call('GET cleanup'), call('GET intake'), call('GET manual/messages'),
          call('GET github/diagnostics').catch(error => ({ error: errorText(error) })),
        ])
      setData({ context, workspaces, watchdog, metrics, ops, sessions, security, notifications, cleanup, intake, manualMessages, github })
    } catch (error) { notify(errorText(error)) } finally { setBusy(false) }
  }, [call, notify])
  useEffect(() => { if (open) void load() }, [open, load])
  const run = async (work: () => Promise<unknown>) => {
    try { await work(); await load() } catch (error) { notify(errorText(error)) }
  }
  const showTranscript = async (sessionId: string) => {
    try {
      const transcript = await call('GET sessions/:id/transcript', { id: sessionId, query: { limit: 200 } })
      setData(current => current ? { ...current, transcript, transcriptId: sessionId } : current)
    } catch (error) { notify(errorText(error)) }
  }
  const openManagedSession = async (sessionId: string) => {
    try {
      const result = await call('GET sessions/:id/open', { id: sessionId })
      if (result.kind === 'transcript') { await showTranscript(sessionId); return }
      await openSession(sessionId)
    } catch (error) { notify(errorText(error)) }
  }
  return <Modal className="dt-operations-modal" open={open} onClose={onClose} title={t('operations')} description={t('operationsHint')}
    closeLabel={t('close')} footer={<Row>
      <Button variant="outline" onClick={() => { void load() }} disabled={busy}>{t('operationsRefresh')}</Button>
      <Button variant="primary" onClick={onClose}>{t('close')}</Button>
    </Row>}>
    {!data ? <Hint>{busy ? t('loading') : t('empty')}</Hint> : <div style={{ display: 'grid', gap: 18 }}>
      <Section title={t('operationsContext')}>
        <Hint>{`${data.context.session.logicalMasterId} · epoch ${data.context.session.epoch} · ${data.context.session.physicalSessionId}`}</Hint>
        <Row>
          <Button variant="outline" size="sm" onClick={() => { void run(() => call('POST context/checkpoint', { body: { reason: 'panel' } })) }}>
            {t('operationsCheckpoint')}
          </Button>
          <Button variant="outline" size="sm" onClick={() => { void run(() => call('POST context/rollover', { body: {} })) }}>
            {t('operationsRollover')}
          </Button>
        </Row>
        <Json value={{ snapshot: { estimatedTokens: data.context.snapshot.estimatedTokens, budgetTokens: data.context.snapshot.budgetTokens,
          usageRatio: data.context.snapshot.usageRatio, compactRecommended: data.context.snapshot.compactRecommended,
          activeTickets: data.context.snapshot.activeTickets.length, humanConstraints: data.context.snapshot.humanConstraints },
        checkpoints: data.context.checkpoints.length, pendingCandidates: data.context.pendingCandidates }} />
      </Section>
      <Section title={t('operationsWorkspaces')} count={data.workspaces.items.length}>
        <Row>
          <Input value={workspaceName} onChange={event => setWorkspaceName(event.target.value)} placeholder={t('operationsWorkspaceName')} />
          <Button variant="outline" size="sm" disabled={!workspaceName.trim()} onClick={() => { void run(async () => {
            await call('POST workspaces', { body: { name: workspaceName } }); setWorkspaceName('')
          }) }}>{t('operationsCreate')}</Button>
        </Row>
        <ul className="dt-list">{data.workspaces.items.map(item => <li key={item.id} className="dt-row"><div className="dt-row-main">
          <div className="dt-row-title">{item.name} · {item.id} · {item.status}{data.workspaces.active.id === item.id ? ` · ${t('operationsActive')}` : ''}</div>
          <Row>
            <Button variant="outline" size="sm" disabled={item.status === 'archived' || data.workspaces.active.id === item.id}
              onClick={() => { void run(() => call('POST workspaces/:id/switch', { id: item.id })) }}>{t('operationsSwitch')}</Button>
            {item.status === 'active' && item.id !== 'default' && <Button variant="ghost" size="sm"
              onClick={() => { void run(() => call('POST workspaces/:id/action', { id: item.id, body: { action: 'archive' } })) }}>{t('operationsArchive')}</Button>}
            {item.status === 'archived' && <Button variant="ghost" size="sm"
              onClick={() => { void run(() => call('POST workspaces/:id/action', { id: item.id, body: { action: 'restore' } })) }}>{t('operationsRestore')}</Button>}
          </Row>
        </div></li>)}</ul>
      </Section>
      <Section title={t('operationsSessions')} count={data.sessions.length}>
        <ul className="dt-list">{data.sessions.map(session => <li key={session.id} className="dt-row"><div className="dt-row-main">
          <div className="dt-row-title">{session.role === 'master' ? t('operationsMasterSession') : session.ticketId ?? session.id} · {session.state}</div>
          <div className="dt-row-meta">{session.id}{session.directory ? ` · ${session.directory}` : ''}</div>
          <Row>
            <Button variant="outline" size="sm" onClick={() => { void openManagedSession(session.id) }}>
              {t('openSession')}
            </Button>
            <Button variant="ghost" size="sm" onClick={() => { void showTranscript(session.id) }}>{t('operationsTranscript')}</Button>
          </Row>
        </div></li>)}</ul>
        {data.transcript && <div><Hint>{`${t('operationsTranscript')} · ${data.transcriptId ?? data.transcript.sessionId}`}</Hint>
          <Json value={data.transcript.messages} /></div>}
      </Section>
      <Section title={t('operationsWatchdog')}>
        <Row><Button variant="outline" size="sm" onClick={() => { void run(() => call('POST watchdog/scan')) }}>{t('operationsScan')}</Button></Row>
        <Hint>{data.watchdog.health.detail}</Hint>
        <Json value={{ config: data.watchdog.config, findings: data.watchdog.findings.slice(0, 10) }} />
      </Section>
      <Section title={t('operationsCleanup')}>
        <Row>
          <Button variant="outline" size="sm" onClick={() => { void run(async () => {
            const report = await call('POST cleanup/run', { body: { dryRun: true } })
            setData(current => current ? { ...current, cleanupReport: report } : current)
          }) }}>{t('operationsDryRun')}</Button>
          <Button variant="ghost" size="sm" onClick={() => { void run(async () => {
            if (typeof window !== 'undefined' && typeof window.confirm === 'function' && !window.confirm(t('operationsApplyConfirm'))) return
            const report = await call('POST cleanup/run', { body: { dryRun: false } })
            setData(current => current ? { ...current, cleanupReport: report } : current)
          }) }}>{t('operationsApply')}</Button>
          <Button variant="ghost" size="sm" onClick={() => { void run(() => call('POST cleanup/workspaces', { body: { dryRun: true } })) }}>
            {t('operationsWorkerWorkspaces')}
          </Button>
        </Row>
        <Json value={data.cleanupReport ?? { config: data.cleanup.config, candidates: data.cleanup.plan.candidates.length,
          skipped: data.cleanup.plan.skipped, warnings: data.cleanup.plan.disk.warnings }} />
      </Section>
      <Section title={t('operationsOps')}>
        <Row><Button variant="outline" size="sm" onClick={() => { void run(() => call('POST ops/backup', { body: {} })) }}>
          {t('operationsBackup')}</Button></Row>
        <Json value={{ diagnostics: data.ops.checks, disk: data.ops.disk, backups: data.ops.backups.map(item => ({ id: item.id, at: item.at,
          bytes: item.bytes })) }} />
      </Section>
      <Section title={t('operationsSecurity')}>
        <Json value={{ config: data.security.config, events: data.security.events.slice(0, 20) }} />
      </Section>
      <Section title={t('operationsNotifications')}>
        <Json value={{ config: data.notifications.config, summary: data.notifications.summary,
          history: data.notifications.history.slice(0, 20) }} />
      </Section>
      <Section title={t('operationsMetrics')}>
        <Json value={{ health: data.metrics.health, quota: data.metrics.quota, usage: data.metrics.usage,
          series: Object.keys(data.metrics.snapshot).length }} />
      </Section>
      <Section title={t('operationsGithub')}>
        <Json value={data.github} />
      </Section>
      <Section title={t('operationsIntake')}>
        <Hint>{`${data.intake.operatorId} · allowed: ${String(data.intake.allowed)} · sessions: ${data.intake.sessions.length}`}</Hint>
        <Row>
          <Button variant="outline" size="sm" onClick={() => { void run(() => call('PUT intake/config', { body: { allowOperator: true } })) }}>
            {t('operationsAllowOperator')}
          </Button>
          <Button variant="ghost" size="sm" onClick={() => { void run(() => call('POST intake/sessions')) }}>{t('operationsNewIntake')}</Button>
        </Row>
        <Json value={{ sessions: data.intake.sessions.slice(-5), outbox: data.intake.outbox.slice(-5) }} />
      </Section>
      <Section title={t('operationsManual')}>
        <Row>
          <Input value={manualActor} onChange={event => setManualActor(event.target.value)} placeholder={t('operationsManualActor')} />
          <Input value={manualText} onChange={event => setManualText(event.target.value)} placeholder={t('operationsManualText')} />
          <Button variant="ghost" size="sm" disabled={!manualActor.trim()} onClick={() => { void run(() =>
            call('PUT manual/config', { body: { actorId: manualActor, allowActor: true } })) }}>{t('operationsAllowActor')}</Button>
          <Button variant="outline" size="sm" disabled={!manualText.trim() || !manualActor.trim()} onClick={() => { void run(async () => {
            await call('POST manual/triggers', { body: { text: manualText, actorId: manualActor } }); setManualText('')
          }) }}>{t('operationsSubmit')}</Button>
        </Row>
        <Json value={data.manualMessages.slice(-10)} />
      </Section>
    </div>}
  </Modal>
}
