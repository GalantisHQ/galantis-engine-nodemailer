import { readFileSync } from 'node:fs'
import { createServer, type IncomingHttpHeaders } from 'node:http'
import type { AddressInfo } from 'node:net'

import { Ajv2020 } from 'ajv/dist/2020.js'

/*
 * A server on this machine that answers as the API of Galantis Engine does. It holds each email to
 * schema.json, which is the request of `POST /messages` in the API description, holds each
 * Idempotency-Key to its first body, and sends nothing.
 */

type Body = Record<string, any>
export type Call = { method: string; url: string; headers: IncomingHttpHeaders; body: Body }
type Answer = { status: number; body: unknown; headers?: Record<string, string> }

const schema = JSON.parse(readFileSync(new URL('./schema.json', import.meta.url), 'utf8'))
const fits = new Ajv2020({ strict: false, validateFormats: false }).compile(schema)
export const ID = '018f3b1e-7c2a-7f10-9a5e-3c1d2b4a5f60'
const page = (word: string) => `https://www.galantis.com/engine/messaging/errors/${word}.md`

export function error(status: number, code: string, rule: string, fix: string, pointer = ''): Answer {
  return {
    status,
    body: {
      error: { code, message: 'The request was refused.', fix, docs_url: page(rule), details: [{ pointer, rule, message: fix }] },
    },
  }
}

export function refused(gate: string, reason: string, fix: string, more: Body = {}): Answer {
  return {
    status: 202,
    body: { id: ID, status: 'refused', decision: { admitted: false, gate, reason, fix, docs_url: page(reason) }, ...more },
  }
}

function answerTo(body: Body): Answer {
  if (!fits(body)) {
    const [first] = fits.errors ?? []
    return error(422, 'validation_failed', 'schema', `${first?.instancePath} ${first?.message}`, first?.instancePath)
  }
  if (body.category === undefined)
    return error(422, 'validation_failed', 'category_required', 'Say what the message is for.', '/category')
  if (body.to === 'suppressed@test.galantisemail.com')
    return refused('suppression', 'recipient_suppressed', 'Stop sending to this address.')
  return { status: 202, body: { id: ID, status: 'queued', decision: { admitted: true } } }
}

export async function standIn() {
  const calls: Call[] = []
  const kept = new Map<string, { sent: string; answer: Answer }>()
  /** Answers to give first, one a call. `cut` breaks the connection after the call was carried out. */
  const next: (Answer | 'cut')[] = []
  let scopes = ['messages:send']

  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(chunk as Buffer)
    const sent = Buffer.concat(chunks).toString()
    const { method = '', url = '', headers } = request
    const body = sent === '' ? {} : (JSON.parse(sent) as Body)
    calls.push({ method, url, headers, body })
    const key = String(headers['idempotency-key'] ?? '')
    const early = next.shift()

    let answer: Answer
    let replayed = false
    if (early !== undefined && early !== 'cut') answer = early
    else if (headers.authorization !== 'Bearer gk_test')
      answer = error(401, 'unauthenticated', 'unauthenticated', 'Copy the key again, whole.')
    else if (method === 'GET' && url === '/api/v1/auth/credential') answer = { status: 200, body: { scopes } }
    else if (method !== 'POST' || url !== '/api/v1/messages')
      answer = error(404, 'not_found', 'not_found', 'Check the address.')
    else if (key.length < 8 || key.length > 128)
      answer = error(422, 'validation_failed', 'idempotency_key_invalid', 'A key has 8 to 128 characters.')
    else {
      const known = kept.get(key)
      replayed = known?.sent === sent
      if (known !== undefined && !replayed)
        answer = error(409, 'conflict', 'idempotency_key_reused', 'Use a new key for a changed request.')
      else answer = known?.answer ?? answerTo(body)
      if (known === undefined && answer.status < 300) kept.set(key, { sent, answer })
    }
    if (early === 'cut') return void request.socket.destroy()
    response.writeHead(answer.status, {
      'Content-Type': 'application/json',
      ...(replayed ? { 'Idempotent-Replayed': 'true' } : {}),
      ...answer.headers,
    })
    response.end(typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body))
  })
  await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready))
  const { port } = server.address() as AddressInfo
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    calls,
    next,
    allow: (given: string[]) => void (scopes = given),
    /** How many emails would have left. */
    sent: () => kept.size,
    reset() {
      calls.length = 0
      next.length = 0
      kept.clear()
      scopes = ['messages:send']
    },
    close: () => {
      server.closeAllConnections()
      return new Promise((done) => server.close(done))
    },
  }
}
