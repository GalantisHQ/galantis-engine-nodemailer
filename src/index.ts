import { createHash } from 'node:crypto'

import { CLIENT } from './client.ts'
import { checkKey, type EngineOptions, type Message, sendMessage } from './engine.ts'
import { type Mail, messageOf } from './message.ts'

export { GalantisError, type ErrorCode } from './engine.ts'

export type GalantisOptions = EngineOptions & {
  /** What your emails are for: `transactional` where you do not say it. */
  category?: 'transactional' | 'authentication' | 'marketing' | undefined
}

/** What `sendMail` gives back. */
export type GalantisInfo = {
  /** The id of the email at Galantis Engine. Your webhooks and your console know it by this. */
  messageId: string
  envelope: { from: string | false; to: string[] }
  /** Everybody the email goes to: `to`, `cc` and `bcc`. */
  accepted: string[]
  /** Nobody: when we refuse one address, no one gets the email and `sendMail` throws. */
  rejected: string[]
  /** `queued`, or `waiting_for_approval`. */
  response: string
  /** True where we had this email already, so nothing was sent a second time. */
  replayed: boolean
}

type Callback<Value> = (error: Error | null, value: Value) => void

/** A transport as `nodemailer.createTransport` takes it, in every version that has transports. */
export type GalantisTransport = {
  name: string
  version: string
  send(mail: any, callback: Callback<GalantisInfo>): void
  verify(): Promise<true>
  verify(callback: Callback<true>): void
}

/** `nodemailer.createTransport(galantis({ apiKey }))` sends each email with one HTTPS call. */
export function galantis(options: GalantisOptions): GalantisTransport {
  function verify(): Promise<true>
  function verify(callback: Callback<true>): void
  function verify(callback?: Callback<true>): Promise<true> | void {
    const checked = checkKey(options).then(() => true as const)
    if (callback === undefined) return checked
    answer(checked, callback)
  }
  return {
    name: 'galantis',
    version: CLIENT.version,
    send: (mail: Mail, callback) => answer(send(mail, options), callback),
    verify,
  }
}

/** Gives a promise to a callback. What the callback throws is its own, so it does not come back as a failure. */
function answer<Value>(promise: Promise<Value>, callback: Callback<Value>): void {
  promise.then(
    (value) => setImmediate(callback, null, value),
    (error) => setImmediate(callback as (error: Error) => void, error),
  )
}

async function send(mail: Mail, options: GalantisOptions): Promise<GalantisInfo> {
  const { message, key, messageId, envelope } = await messageOf(mail, options.category ?? 'transactional')
  const sent = await sendMessage(options, message, key ?? keyOf(messageId, message))
  return {
    messageId: sent.id,
    envelope,
    accepted: envelope.to,
    rejected: [],
    response: sent.status,
    replayed: sent.replayed,
  }
}

/**
 * The Idempotency-Key of an email with a `messageId` of your own: the same for the same id and the same
 * person. Without one it is a new key, as `sendMail` makes a new Message-ID on every call. Only a digest
 * travels, because an id can hold an address.
 */
function keyOf(messageId: string | undefined, message: Message): string | undefined {
  if (messageId === undefined) return undefined
  return createHash('sha256').update(JSON.stringify([messageId, message.to])).digest('hex')
}
