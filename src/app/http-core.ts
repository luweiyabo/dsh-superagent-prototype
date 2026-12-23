/** Shared management HTTP helpers: route matching, JSON bodies/responses, same-origin checks, and redacted failures. */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import type { RouteParams } from './api.ts'
import { SetupError } from '../setup.ts'
import { UserError } from '../core/index.ts'
import { SettingsConflict } from './settings.ts'
import { PromptConflict } from './prompts.ts'
import { redactValue } from './security.ts'

/** Route failure with a client-facing HTTP status; malformed requests use 400, missing records 404 and state conflicts 409. */
export class RouteError extends Error {
  constructor(readonly status: 400 | 403 | 404 | 409, message: string) { super(message) }
}

/** Read a bounded JSON request body. */
export async function readBody(req: IncomingMessage, maxBytes = 128 * 1024): Promise<unknown> {
  let size = 0; const chunks: Buffer[] = []
  for await (const chunk of req) {
    const bytes = Buffer.from(chunk); size += bytes.length
    if (size > maxBytes) throw new RouteError(400, `Request exceeds ${maxBytes} bytes`)
    chunks.push(bytes)
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown }
  catch { throw new RouteError(400, 'The request body is not JSON') }
}

/** Write a JSON management response with no-store caching and sniffing protection. */
export function json(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
  res.end(JSON.stringify(value))
}

/** Whether a management request carries the loopback host, panel marker and matching optional Origin. */
export function sameOrigin(req: Pick<IncomingMessage, 'headers'>, port: number | undefined): boolean {
  const host = req.headers.host
  if (port === undefined || (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`)) return false
  return req.headers['x-orchestrator-request'] === '1' && (req.headers.origin === undefined || req.headers.origin === `http://${host}`)
}

/** Map errors to HTTP status codes and secret-redacted structured payloads that the panel localizes. */
export function failure(error: unknown): [number, Record<string, unknown>] {
  if (error instanceof z.ZodError) {
    const issues = error.issues.map(issue => ({ path: issue.path.join('.'), message: issue.message }))
    return [400, redactValue({ error: `Invalid settings: ${issues.map(issue => issue.path).join(', ')}`, issues })]
  }
  if (error instanceof SetupError) return [400, redactValue({ error: error.message, setup: error.problem })]
  if (error instanceof RouteError) return [error.status, redactValue({ error: error.message })]
  if (error instanceof UserError) {
    return [error.missing ? 404 : 400, redactValue({ error: error.message, code: error.code, values: error.values })]
  }
  if (error instanceof SettingsConflict || error instanceof PromptConflict) return [409, redactValue({ error: error.message })]
  return [500, redactValue({ error: error instanceof Error ? error.message : String(error) })]
}

/** Decode one URL path segment, rejecting malformed percent escapes with 400. */
export function decoded(segment: string): string {
  try { return decodeURIComponent(segment) } catch { throw new RouteError(400, 'A path segment has a malformed escape') }
}

/** One matched management route with decoded path parameters and a lazily read request body. */
export interface RouteInput<K extends string> {
  params: RouteParams<K>; query: Record<string, string>; body: (maxBytes?: number) => Promise<unknown>
}

/** Find the first route in a `'METHOD path'` table matching a method and already-split path segments, decoding parameters. */
export function match<T extends object>(table: T, method: string, segments: string[]):
  { key: keyof T & string; run: (input: never) => unknown; params: Record<string, string> } | undefined {
  for (const [route, candidate] of Object.entries(table) as [keyof T & string, unknown][]) {
    if (typeof candidate !== 'function') continue
    const [verb, path] = route.split(' ') as [string, string]
    const pattern = path.split('/')
    const fits = pattern.length === segments.length && pattern.every((part, index) => part.startsWith(':') || part === segments[index])
    if (verb !== method || !fits) continue
    const params: Record<string, string> = {}
    pattern.forEach((part, index) => { if (part.startsWith(':')) params[part.slice(1)] = decoded(segments[index]!) })
    return { key: route, run: candidate as (input: never) => unknown, params }
  }
  return undefined
}
