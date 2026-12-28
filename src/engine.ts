import { randomUUID } from 'node:crypto'

import { CLIENT } from './client.ts'

/*
 * The two calls to Galantis Engine that this package makes: `POST /messages` sends one email, and
 * `GET /auth/credential` tells what a key may do. The attempts of one send share one Idempotency-Key, so a
 * connection that breaks in between never sends an email twice.
 */

const API = 'https://api.engine.galantis.com'

const FIRST_PAUSE = 500
const LONGEST_PAUSE = 8_000
/** The most seconds a call waits because the API asks it to. */
const LONGEST_ASKED = 30

/** The hosts that are this machine. Your key goes over plain http to no other. */
const THIS_MACHINE = /^(?:localhost|127\.\d+\.\d+\.\d+|\[::1\])$/

export type EngineOptions = {
  /** The key of your project. */
  apiKey: string | undefined
  /** How long one attempt may take, in milliseconds. 30,000 where you do not say it. */
  timeout?: number | undefined
  /** How often a call is made again after a failure that can pass. Twice where you do not say it. */
  maxRetries?: number | undefined
  /** Another address of the API, for a test: a scheme, a host and perhaps a port. */
  baseUrl?: string | undefined
}

/** One email in the fields of the API. */
export type Message = Record<string, unknown>

export type Sent = {
  id: string
  /** `queued`, or `waiting_for_approval` where a member of the project says yes first. */
  status: string
  /** True where the API had this email already, so nothing was sent a second time. */
  replayed: boolean
}

/** The codes of Nodemailer that this package uses. */
export type ErrorCode =
  | 'EAUTH'
  | 'ECONFIG'
  | 'ECONNECTION'
  | 'EENVELOPE'
  | 'EMESSAGE'
  | 'ETIMEDOUT'

type Said = {
  code: ErrorCode
  reason: string
  fix: string
  docsUrl?: string | null
  status?: number | null
  id?: string | null
  permanent?: boolean
}

/** Why an email did not go, and what to do about it. */
export class GalantisError extends Error {
  override readonly name = 'GalantisError'
  /** The kind of failure, in the words of Nodemailer: `EAUTH` is the key, `EENVELOPE` an address. */
  readonly code: ErrorCode
  /** Our word for it, such as `recipient_suppressed`. */
  readonly reason: string
  /** What to do, as a sentence. */
  readonly fix: string
  /** The page that explains it. */
  readonly docsUrl: string | null
  /** The HTTP status of the answer, or null where there was none. */
  readonly status: number | null
  /** The id of an email we refused. */
  readonly id: string | null
  /** False where the same email can go when you send it again later. */
  readonly permanent: boolean

  constructor(said: Said) {
    super([`${said.reason}: ${said.fix}`, said.docsUrl].filter(Boolean).join(' '))
    this.code = said.code
    this.reason = said.reason
    this.fix = said.fix
    this.docsUrl = said.docsUrl ?? null
    this.status = said.status ?? null
    this.id = said.id ?? null
    this.permanent = said.permanent ?? true
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const textOr = <Other>(value: unknown, other: Other): string | Other =>
  typeof value === 'string' && value !== '' ? value : other

/** The API at this address, or an error where the text is no address. */
function addressOf(baseUrl: string = API): string {
  const url = URL.canParse(baseUrl) ? new URL(baseUrl) : null
  const plain = url?.protocol === 'http:' && THIS_MACHINE.test(url.hostname)
  if (url === null || url.pathname !== '/' || !(plain || url.protocol === 'https:'))
    throw new GalantisError({
      code: 'ECONFIG',
      reason: 'options_invalid',
      fix: 'Leave `baseUrl` out, or give https and a host with no path. Plain http is for this machine alone.',
    })
  return `${url.origin}/api/v1`
}

/** Sends one email, or throws a GalantisError that says why it did not go. */
export async function sendMessage(
  options: EngineOptions,
  message: Message,
  key: string = randomUUID(),
): Promise<Sent> {
  // Every attempt sends the same bytes: the API compares them under one key.
  const { answer, response } = await call(options, 'POST', '/messages', JSON.stringify(message), key)
  return decided(answer, response)
}

/** Whether this key may send. Sends nothing. */
export async function checkKey(options: EngineOptions): Promise<void> {
  const { answer } = await call(options, 'GET', '/auth/credential')
  if (Array.isArray(answer.scopes) && answer.scopes.includes('messages:send')) return
  throw new GalantisError({
    code: 'EAUTH',
    reason: 'insufficient_scope',
    fix: 'This key may not send messages. Make one in your console that has `messages:send`.',
  })
}

type Answered = { answer: Record<string, unknown>; response: Response }
/** `pause` is null where the same call would end the same way, and undefined where the API names no time. */
type Failed = { error: GalantisError; pause: number | null | undefined }

async function call(
  options: EngineOptions,
  method: 'GET' | 'POST',
  path: string,
  body?: string,
  key?: string,
): Promise<Answered> {
  const { apiKey = '', maxRetries = 2 } = options
  const address = addressOf(options.baseUrl) + path
  if (!/^gk_\S+$/.test(apiKey))
    throw new GalantisError({
      code: 'EAUTH',
      reason: 'key_missing',
      fix: 'There is no `apiKey`, or it does not start with gk_. Put the key of your project in GALANTIS_API_KEY, and give that as `apiKey`.',
    })
  const headers: Record<string, string> = {
    Authorization: `Bearer ${apiKey}`,
    Accept: 'application/json',
    'Galantis-Client': `${CLIENT.name}/${CLIENT.version}`,
  }
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  if (key !== undefined) headers['Idempotency-Key'] = key

  for (let made = 0; ; made += 1) {
    const ended = await attempt(address, { method, headers, ...(body && { body }) }, options.timeout ?? 30_000)
    if (!('error' in ended)) return ended
    if (ended.pause === null || made >= maxRetries) throw ended.error
    const pause = ended.pause ?? Math.min(LONGEST_PAUSE, FIRST_PAUSE * 2 ** made)
    await new Promise((done) => setTimeout(done, pause))
  }
}

async function attempt(address: string, request: RequestInit, timeout: number): Promise<Answered | Failed> {
  let response: Response
  let text: string
  try {
    // A redirect is not followed: your key would travel to an address nobody gave.
    response = await fetch(address, { ...request, redirect: 'manual', signal: AbortSignal.timeout(timeout) })
    text = await response.text()
  } catch (thrown) {
    const late = thrown instanceof Error && thrown.name === 'TimeoutError'
    const said = late ? `The API gave no answer within ${timeout / 1000} seconds.` : 'The API was not reached.'
    return {
      error: new GalantisError({
        code: late ? 'ETIMEDOUT' : 'ECONNECTION',
        reason: late ? 'timed_out' : 'connection_failed',
        fix: `${said} Try again. An email with an id or a key of your own is not sent twice.`,
        permanent: false,
      }),
      pause: undefined,
    }
  }
  const answer = parsed(text)
  return response.ok && isRecord(answer) ? { answer, response } : failed(answer, response)
}

function parsed(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/** What the API says of an email it took. Any other word but `refused` is not one we know. */
const TAKEN: ReadonlySet<unknown> = new Set(['queued', 'waiting_for_approval'])

/** The checks of the API that are about the person an email goes to. */
const ABOUT_A_PERSON: ReadonlySet<unknown> = new Set(['addressability', 'consent', 'suppression'])

/** An answer that an email was decided. A refused one is a `202` too, so the status alone says nothing. */
function decided(answer: Record<string, unknown>, response: Response): Sent {
  const { id, status, decision } = answer
  if (typeof id === 'string' && typeof status === 'string' && TAKEN.has(status))
    return { id, status, replayed: response.headers.get('idempotent-replayed') === 'true' }
  if (status !== 'refused') throw unreadable(response).error
  const why = isRecord(decision) ? decision : {}
  // With copies nobody gets the email when one address is refused. The answer says which, such as `/bcc/0`.
  const place = textOr(answer.refused_recipient, '/to')
  const about = place === '/to' ? '' : ` It is about the address in \`${place}\`, and nobody got this email.`
  throw new GalantisError({
    code: ABOUT_A_PERSON.has(why.gate) ? 'EENVELOPE' : 'EMESSAGE',
    reason: textOr(why.reason, 'message_refused'),
    fix: textOr(why.fix, 'The email was refused. Look it up in your console: it says why.') + about,
    docsUrl: textOr(why.docs_url, null),
    status: response.status,
    id: textOr(id, null),
  })
}

function failed(answer: unknown, response: Response): Failed {
  const { status } = response
  const said = isRecord(answer) && isRecord(answer.error) ? answer.error : null
  if (said === null) return unreadable(response)
  const details = Array.isArray(said.details) ? said.details.filter(isRecord) : []
  const rule = textOr(details[0]?.rule, null)
  const passes = status === 429 || status >= 500 || (status === 409 && rule === 'idempotency_in_flight')
  const about = textOr(details[0]?.pointer, '')
  return {
    error: new GalantisError({
      code:
        status === 401 || status === 403 ? 'EAUTH' : /^\/(?:to|cc|bcc|from)\b/.test(about) ? 'EENVELOPE' : 'EMESSAGE',
      reason: rule ?? textOr(said.code, 'answer_unreadable'),
      fix: textOr(said.fix, textOr(said.message, 'The API refused the call.')),
      docsUrl: textOr(said.docs_url, null),
      status,
      permanent: !passes,
    }),
    pause: passes ? asked(response) : null,
  }
}

/** How long the API asks to wait, undefined where it does not say, and null where that is too long here. */
function asked(response: Response): number | null | undefined {
  const seconds = response.headers.get('retry-after') ?? ''
  if (!/^\d{1,9}$/.test(seconds)) return response.status === 429 ? null : undefined
  return Number(seconds) > LONGEST_ASKED ? null : Number(seconds) * 1000
}

function unreadable(response: Response): Failed {
  const passes = response.status >= 500
  return {
    error: new GalantisError({
      code: 'ECONNECTION',
      reason: 'answer_unreadable',
      fix: `The answer ${response.status} is not one of the API. Check \`baseUrl\`, and that nothing in between changes its answers.`,
      status: response.status,
      permanent: !passes,
    }),
    pause: passes ? asked(response) : null,
  }
}
