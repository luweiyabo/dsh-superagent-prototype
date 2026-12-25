// @vitest-environment jsdom
/** Panel project switcher, project creation, and project lifecycle actions. */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { App } from '../src/client/app.tsx'
import { zh } from '../src/client/locales.ts'
import type { T } from '../src/client/text.ts'

declare global { var IS_REACT_ACT_ENVIRONMENT: boolean }
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const t = ((key: keyof typeof zh, values: Record<string, unknown> = {}) => {
  const template = zh[key] ?? key
  return template.replace(/\{(\w+)\}/g, (match, name: string) => name in values ? String(values[name]) : match)
}) as T

type Project = { id: string; name: string; rootPath: string; repository?: string; maxWorkers?: number; weight?: number; status: 'active' | 'paused' | 'archived'; createdAt: string; updatedAt: string }
const at = '2026-12-23T00:00:00Z'
let projects: Project[] = []
let requests: { path: string; method: string; body?: unknown }[] = []
let failProjectState: number | undefined
let root: Root | undefined
let container: HTMLElement | undefined
const settle = async () => {
  for (let index = 0; index < 6; index++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
}
const state = () => ({ masterId: '', paused: false, health: {}, load: { running: 0, queued: 0, maxWorkers: 3 },
  setup: { machine: { stateDir: '/srv/dsh-superagent', promptMaxChars: 100000, admissionContextMaxPages: 10, admissionContextTimeoutMs: 15000 },
    problem: null, feishuProblem: null, accounts: null }, projects })
const projectState = (id: string) => ({ ...state(), masterId: `${id}-master` })
const overview = () => ({ problems: [], person: [], executor: { running: 0, queued: 0, maxWorkers: 3, idle: 0 },
  flow: { received: 0, filtered: 0, triggers: 0, judged: 0, accepted: 0, evaluating: 0, dropped: 0 }, policyVersion: 'v' })

function serve(initial: Project[] = [{ id: 'alpha', name: 'Alpha', rootPath: '/srv/alpha', status: 'active', createdAt: at, updatedAt: at }]) {
  projects = initial.map(project => ({ ...project }))
  requests = []
  failProjectState = undefined
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit): Promise<Response> => {
    const address = new URL(url, 'http://127.0.0.1:3082')
    const path = address.pathname.replace('/orchestrator/api/', '')
    const method = init?.method ?? 'GET'
    const body: unknown = init?.body ? JSON.parse(String(init.body)) : undefined
    requests.push({ path, method, ...body === undefined ? {} : { body } })
    if (method === 'GET' && path === 'state') return Response.json(state())
    if (method === 'GET' && path === 'overview') return Response.json(overview())
    const projectStateMatch = /^projects\/([^/]+)\/state$/.exec(path)
    if (method === 'GET' && projectStateMatch) {
      if (failProjectState) return Response.json({ error: 'Project state conflict' }, { status: failProjectState })
      const project = projects.find(item => item.id === projectStateMatch[1])
      if (!project) return Response.json({ error: `Unknown project: ${projectStateMatch[1]}` }, { status: 404 })
      if (project.status === 'archived') return Response.json({ error: `Project is archived: ${project.id}` }, { status: 409 })
      return Response.json(projectState(project.id))
    }
    const projectOverview = /^projects\/([^/]+)\/overview$/.exec(path)
    if (method === 'GET' && projectOverview) return Response.json(overview())
    if (method === 'POST' && path === 'projects') {
      const input = body as { name: string; rootPath: string; repository?: string; maxWorkers?: number; weight?: number }
      const id = input.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')
      const project: Project = { id, name: input.name, rootPath: input.rootPath, status: 'active', createdAt: at, updatedAt: at,
        ...(input.repository ? { repository: input.repository } : {}),
        ...(input.maxWorkers !== undefined ? { maxWorkers: input.maxWorkers } : {}),
        ...(input.weight !== undefined ? { weight: input.weight } : {}) }
      projects = [...projects, project]
      return Response.json(project)
    }
    const patch = /^projects\/([^/]+)$/.exec(path)
    if (method === 'PATCH' && patch) {
      const id = patch[1]!
      const input = body as Partial<Project> & { repository?: string | null; maxWorkers?: number | null; weight?: number | null }
      const project = projects.find(item => item.id === id)!
      Object.assign(project, {
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.rootPath !== undefined ? { rootPath: input.rootPath } : {}),
        ...(input.maxWorkers === null ? { maxWorkers: undefined } : input.maxWorkers !== undefined ? { maxWorkers: input.maxWorkers } : {}),
        ...(input.weight === null ? { weight: undefined } : input.weight !== undefined ? { weight: input.weight } : {}),
      })
      if (input.repository === null) delete project.repository
      else if (input.repository !== undefined) project.repository = input.repository
      return Response.json(project)
    }
    if (method === 'GET' && /^projects\/[^/]+\/settings$/.test(path)) {
      return Response.json({ blocks: { policy: { value: {}, revision: 0 }, eval: { value: {}, revision: 0 }, executor: { value: {}, revision: 0 } },
        sources: [], policyVersion: 'v', environment: { root: '', variables: [] } })
    }
    const action = /^projects\/([^/]+)\/action$/.exec(path)
    if (method === 'POST' && action) {
      const id = action[1]!
      const kind = (body as { action: 'pause' | 'resume' | 'archive' | 'restore' }).action
      const status = kind === 'pause' ? 'paused' : kind === 'archive' ? 'archived' : kind === 'restore' ? 'paused' : 'active'
      const project = projects.find(item => item.id === id)!
      project.status = status
      return Response.json({ project })
    }
    const remove = /^projects\/([^/]+)$/.exec(path)
    if (method === 'DELETE' && remove) {
      const id = remove[1]!
      const removed = projects.find(item => item.id === id)!
      projects = projects.filter(item => item.id !== id)
      return Response.json({ removed })
    }
    return Response.json({ error: 'unavailable' }, { status: 503 })
  }))
}

function render() {
  container = document.createElement('div'); document.body.append(container)
  root = createRoot(container)
  return act(async () => {
    root!.render(<App t={t} openSession={async () => {}} deploymentForm={undefined as never} />)
  })
}

afterEach(() => {
  act(() => { root?.unmount() })
  root = undefined
  container?.remove()
  vi.unstubAllGlobals()
})

const button = (name: string) => [...document.querySelectorAll('button')].find(item => item.textContent?.trim() === name)!
const input = (label: string) => [...document.querySelectorAll('input')].find(item => item.getAttribute('aria-label') === label)!
async function setValue(element: HTMLInputElement | HTMLSelectElement, value: string) {
  const prototype = element instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype
  await act(async () => {
    Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(element, value)
    element.dispatchEvent(new Event(element instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }))
  })
  await settle()
}
const row = (name: string) => [...document.querySelectorAll('[role="dialog"] .dt-row')]
  .find(item => item.textContent?.includes(name))!

it('lists projects, switches the selected project scope, creates a project, and runs project actions', async () => {
  serve()
  await render()
  await settle()
  const select = document.querySelector<HTMLSelectElement>(`select[aria-label="${zh.projectSelector}"]`)!
  expect([...select.options].map(option => option.value)).toContain('alpha')
  expect(requests.some(request => request.method === 'GET' && request.path === 'state')).toBe(true)

  await setValue(select, 'alpha')
  expect(requests.some(request => request.method === 'GET' && request.path === 'projects/alpha/state')).toBe(true)
  expect(requests.some(request => request.method === 'GET' && request.path === 'projects/alpha/overview')).toBe(true)

  await act(async () => { button(zh.projects).click() })
  await settle()
  await setValue(input(zh.projectName), 'Beta')
  await setValue(input(zh.projectRootPath), '/srv/beta')
  await setValue(input(zh.projectRepository), 'acme/beta')
  await act(async () => { button(zh.projectCreate).click() })
  await settle()
  expect(requests.find(request => request.method === 'POST' && request.path === 'projects')?.body)
    .toEqual({ name: 'Beta', rootPath: '/srv/beta', repository: 'acme/beta' })
  expect([...document.querySelectorAll<HTMLSelectElement>(`select[aria-label="${zh.projectSelector}"]`)[0]!.options].map(option => option.value))
    .toContain('beta')

  await act(async () => { [...row('Beta').querySelectorAll('button')].find(item => item.textContent === zh.projectPause)!.click() })
  await settle()
  expect(requests.find(request => request.method === 'POST' && request.path === 'projects/beta/action'))
    .toMatchObject({ body: { action: 'pause' } })
  expect(row('Beta').textContent).toContain(zh['projectStatus.paused'])
  await act(async () => { [...row('Beta').querySelectorAll('button')].find(item => item.textContent === zh.projectDelete)!.click() })
  await settle()
  expect(requests.some(request => request.method === 'DELETE' && request.path === 'projects/beta')).toBe(true)
  expect([...document.querySelectorAll<HTMLSelectElement>(`select[aria-label="${zh.projectSelector}"]`)[0]!.options].map(option => option.value))
    .not.toContain('beta')
})

it('recovers to host state when the selected project is archived or deleted and hides archived selector options', async () => {
  serve([
    { id: 'alpha', name: 'Alpha', rootPath: '/srv/alpha', status: 'active', createdAt: at, updatedAt: at },
    { id: 'beta', name: 'Beta', rootPath: '/srv/beta', status: 'active', createdAt: at, updatedAt: at },
  ])
  await render()
  await settle()
  const selector = () => document.querySelector<HTMLSelectElement>(`select[aria-label="${zh.projectSelector}"]`)
  await setValue(selector()!, 'alpha')
  expect(requests.some(request => request.method === 'GET' && request.path === 'projects/alpha/state')).toBe(true)
  await act(async () => { button(zh.projects).click() })
  await settle()

  await act(async () => { [...row('Alpha').querySelectorAll('button')].find(item => item.textContent === zh.projectArchive)!.click() })
  await settle()
  expect(requests.find(request => request.method === 'POST' && request.path === 'projects/alpha/action'))
    .toMatchObject({ body: { action: 'archive' } })
  // Archiving the selected project falls back to host state, clears selection, and hides it from the selector.
  expect(selector()!.value).toBe('')
  expect([...selector()!.options].map(option => option.value)).not.toContain('alpha')
  expect(document.querySelector('p.dt-error')).toBeNull()
  expect(row('Alpha').textContent).toContain(zh['projectStatus.archived'])
  const selectAlpha = [...row('Alpha').querySelectorAll('button')]
    .find(item => item.textContent === zh.projectSelect || item.textContent === zh.projectCurrent)! as HTMLButtonElement
  expect(selectAlpha.disabled).toBe(true)

  // Deleting the selected paused project also recovers to host state without a stuck error.
  await setValue(selector()!, 'beta')
  expect(requests.some(request => request.method === 'GET' && request.path === 'projects/beta/state')).toBe(true)
  await act(async () => { [...row('Beta').querySelectorAll('button')].find(item => item.textContent === zh.projectPause)!.click() })
  await settle()
  expect(row('Beta').textContent).toContain(zh['projectStatus.paused'])
  await act(async () => { [...row('Beta').querySelectorAll('button')].find(item => item.textContent === zh.projectDelete)!.click() })
  await settle()
  expect(requests.some(request => request.method === 'DELETE' && request.path === 'projects/beta')).toBe(true)
  expect(selector()).toBeNull()
  expect(document.querySelector('p.dt-error')).toBeNull()
  expect(row('Alpha').textContent).toContain(zh['projectStatus.archived'])
})

it('falls back to host state when a selected project state read returns 404 or 409', async () => {
  serve()
  await render()
  await settle()
  const selector = () => document.querySelector<HTMLSelectElement>(`select[aria-label="${zh.projectSelector}"]`)!
  failProjectState = 409
  await setValue(selector(), 'alpha')
  expect(requests.some(request => request.method === 'GET' && request.path === 'projects/alpha/state')).toBe(true)
  expect(selector().value).toBe('')
  expect([...selector().options].map(option => option.value)).toContain('alpha')
  expect(document.querySelector('p.dt-error')).toBeNull()
  failProjectState = 404
  await setValue(selector(), 'alpha')
  expect(selector().value).toBe('')
  expect(document.querySelector('p.dt-error')).toBeNull()
})

it('edits a project after creation and opens its per-project source settings', async () => {
  serve([{ id: 'alpha', name: 'Alpha', rootPath: '/srv/alpha', repository: 'acme/alpha', maxWorkers: 3,
    status: 'active', createdAt: at, updatedAt: at }])
  await render()
  await settle()
  await act(async () => { button(zh.projects).click() })
  await settle()
  await act(async () => {
    [...row('Alpha').querySelectorAll('button')].find(item => item.textContent?.trim() === zh.projectEdit)!.click()
  })
  await settle()
  const editInput = (label: string) => [...row('Alpha').querySelectorAll('input')]
    .find(item => item.getAttribute('aria-label') === label)! as HTMLInputElement
  await setValue(editInput(zh.projectName), 'Alpha Two')
  await setValue(editInput(zh.projectRootPath), '/srv/alpha-two')
  await setValue(editInput(zh.projectRepository), 'acme/alpha-two')
  await setValue(editInput(zh.projectMaxWorkers), '5')
  await setValue(editInput(zh.projectWeight), '2')
  await act(async () => {
    [...row('Alpha').querySelectorAll('button')].find(item => item.textContent?.trim() === zh.projectSave)!.click()
  })
  await settle()
  expect(requests.find(request => request.method === 'PATCH' && request.path === 'projects/alpha')?.body).toEqual({
    name: 'Alpha Two', rootPath: '/srv/alpha-two', repository: 'acme/alpha-two', maxWorkers: 5, weight: 2,
  })
  expect(row('Alpha Two').textContent).toContain('acme/alpha-two')
  expect(row('Alpha Two').textContent).toContain(zh['projectStatus.active'])
  expect([...document.querySelectorAll<HTMLSelectElement>(`select[aria-label="${zh.projectSelector}"]`)[0]!.options]
    .some(option => option.textContent?.includes('Alpha Two'))).toBe(true)

  await act(async () => {
    [...row('Alpha Two').querySelectorAll('button')].find(item => item.textContent?.trim() === zh.projectConfigureSources)!.click()
  })
  await settle()
  expect(document.querySelector<HTMLSelectElement>(`select[aria-label="${zh.projectSelector}"]`)!.value).toBe('alpha')
  expect(requests.some(request => request.method === 'GET' && request.path === 'projects/alpha/settings')).toBe(true)
  expect(document.querySelector('[role="dialog"]')).toBeNull()
  expect(document.body.textContent).toContain(zh['settingsGroup.source'])
})
