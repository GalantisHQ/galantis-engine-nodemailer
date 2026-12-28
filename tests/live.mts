// The transport against the real API, on a test environment, with a sandbox key. Not part of `npm test`.
//   GALANTIS_TEST_KEY=... GALANTIS_TEST_API=https://<host of a test environment> npm run live
// It stops before the first email when the key is not a sandbox key, refuses the address of
// production, writes only to the sandbox's own recipients and never prints the key.
import nodemailer, { type SendMailOptions } from 'nodemailer'

import { galantis, GalantisError } from '../dist/index.js'

const stop = (words: string): never => {
  console.error(words)
  process.exit(1)
}
const { GALANTIS_TEST_KEY: apiKey = '', GALANTIS_TEST_API: api = '' } = process.env
if (!apiKey || !URL.canParse(api)) stop('Set GALANTIS_TEST_KEY to a sandbox key, and GALANTIS_TEST_API to the address of a test environment.')
const { origin: baseUrl, hostname } = new URL(api)
if (/(^|\.)galantis\.com$/.test(hostname) && !/(^|-|\.)(dev|staging)\./.test(hostname)) stop('This is the address of production. Name a test environment.')

// The transport does not tell whose key it is, so this one question is asked beside it.
const asked = await fetch(`${baseUrl}/api/v1/auth/credential`, { headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' }, redirect: 'error' })
const { environment } = (await asked.json().catch(() => ({}))) as { environment?: string }
if (environment !== 'sandbox') stop(asked.ok ? `The key is a ${environment} key. This check sends with a sandbox key alone.` : `The key did not get in: ${asked.status}. Nothing was sent.`)

let red = 0
const hold = async (what: string, work: () => Promise<[yes: boolean, seen: unknown]>) => {
  const [yes, seen] = await work().catch((thrown: unknown): [boolean, unknown] => [false, String(thrown)])
  // A test environment whose mail service does not say which headers it keeps refuses each one: `header_not_allowed`. That says nothing of this code.
  if (!yes && /header_not_allowed/.test(String(seen))) return console.log(`not run  ${what}: this environment keeps no headers`)
  if (!yes) red += 1
  console.log(`${yes ? 'green' : 'RED  '}  ${what}: ${JSON.stringify(seen).replaceAll(apiKey, '(key)')}`.slice(0, 300))
}

const stamp = Date.now()
const mailer = nodemailer.createTransport(galantis({ apiKey, baseUrl }))
// Without a `from` it leaves from the default sender. A sandbox asks for no domain, so the longest email below names one.
const send = (to: string, more: SendMailOptions = {}) =>
  mailer.sendMail({ to, subject: `Nodemailer live check ${stamp}`, text: 'A check of the transport for Nodemailer.', ...more })
const queued = async (more: SendMailOptions): Promise<[boolean, unknown]> => {
  const info = await send('delivered@test.galantisemail.com', more)
  return [info.response === 'queued' && Boolean(info.messageId), info]
}

await hold('verify says the key may send', async () => [await mailer.verify(), 'yes'])

/** What the API says of the copies of an email. It is asked beside the transport, which only sends. */
const copiesOf = async (id: string): Promise<string> => {
  const answer = await fetch(`${baseUrl}/api/v1/messages/${id}`, { headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' }, redirect: 'error' })
  const { copies } = (await answer.json().catch(() => ({}))) as { copies?: { role: string }[] | null }
  return answer.ok ? (copies ?? []).map(({ role }) => role).join(' and ') : `not told (${answer.status})`
}

const once = { messageId: `<live-${stamp}@nodemailer.check>` }
let first = ''
await hold('an email is queued', async () => {
  const info = await send('delivered@test.galantisemail.com', once)
  first = info.messageId
  return [info.response === 'queued' && first !== '' && !info.replayed, info]
})
await hold('the same email again is the same one', async () => {
  const info = await send('delivered@test.galantisemail.com', once)
  return [info.messageId === first && info.replayed, info]
})
await hold('an email with a sender, html, a file, a picture and a tag is queued', () =>
  queued({
    from: 'Your Shop <orders@example.com>',
    html: '<p>A check of the transport for Nodemailer. <img src="cid:dot" alt=""></p>',
    replyTo: 'Live check <delivered@test.galantisemail.com>',
    headers: { 'X-Galantis-Tag-check': 'live' },
    attachments: [
      { filename: 'check.txt', content: 'A file of the live check.' },
      { filename: 'dot.png', cid: 'dot', content: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', encoding: 'base64' },
    ],
  }))
await hold('an email with a header of your own is queued', () => queued({ headers: { 'X-Check': 'live' } }))
// A label after the plus keeps the recipient of the sandbox, and makes it another address.
await hold('an email with cc and bcc is queued, and the API names both copies', async () => {
  const info = await send('delivered@test.galantisemail.com', { cc: 'delivered+cc@test.galantisemail.com', bcc: 'delivered+bcc@test.galantisemail.com' })
  const copies = await copiesOf(info.messageId)
  return [info.response === 'queued' && copies === 'cc and bcc', `${info.messageId}, ${copies}`]
})
await hold('a suppressed address makes sendMail throw, with the reason and what to do', () =>
  send('suppressed@test.galantisemail.com').then(
    (info): [boolean, unknown] => [false, info],
    (thrown): [boolean, unknown] => [
      thrown instanceof GalantisError && thrown.code === 'EENVELOPE' && thrown.reason === 'recipient_suppressed' && thrown.fix !== '',
      { code: thrown.code, message: String(thrown.message) },
    ],
  ))
await hold('a key nobody knows is an error that says so', () =>
  nodemailer.createTransport(galantis({ apiKey: 'gk_nobody.knows-this', baseUrl })).verify().then(
    (): [boolean, unknown] => [false, 'it got in'],
    (thrown): [boolean, unknown] => [
      thrown instanceof GalantisError && thrown.code === 'EAUTH' && thrown.status === 401 && thrown.fix !== '',
      { code: thrown.code, message: String(thrown.message) },
    ],
  ))

console.log(red ? `${red} red` : 'All green. Not in here: whether an email arrives, which this transport does not read, and a sender on a domain of your own.')
process.exitCode = red ? 1 : 0
