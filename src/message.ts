import { createHash } from 'node:crypto'

import { GalantisError, type Message } from './engine.ts'

/** What this package needs of the mail that Nodemailer hands to a transport. */
export type Mail = {
  data: Record<string, unknown>
  /** Reads files, links and streams, and splits the addresses. */
  normalize(callback: (error: Error | null, data: Record<string, unknown>) => void): void
  message: { getEnvelope(): { from: string | false; to: string[] } }
}

type Address = { address?: string; name?: string; group?: Address[] }

export type Read = {
  message: Message
  /** The `X-Galantis-Idempotency-Key` of the email. */
  key: string | undefined
  /** The `messageId` the caller wrote. Nodemailer's own is another one on every call. */
  messageId: string | undefined
  envelope: { from: string | false; to: string[] }
}

/** Fields of Nodemailer that change what a person gets, and that the API has no place for. */
const NOT_TAKEN: Record<string, string> = {
  alternatives: 'Leave it out, or put the file in `attachments`.',
  amp: 'Leave it out.',
  dkim: 'Leave it out: we sign each email for your domain.',
  envelope: 'Write the people in `to`, `cc` and `bcc`, and the sender in `from`.',
  icalEvent: 'Put the .ics file in `attachments`.',
  list: 'Leave it out: we write the unsubscribe headers.',
  otp: 'Write the code in `text` or `html`.',
  raw: 'Give `subject`, and `text` or `html`.',
  sender: 'Write the sender in `from`.',
  watchHtml: 'Leave it out.',
}

/** The headers that are for us. The person who gets the email does not see them. */
const OURS = 'x-galantis-'
const OUR_KEY = 'x-galantis-idempotency-key'
const OUR_CATEGORY = 'x-galantis-category'
const OUR_TAG = 'x-galantis-tag-'

function wrong(what: string, fix: string, code: 'EMESSAGE' | 'EENVELOPE' = 'EMESSAGE'): GalantisError {
  return new GalantisError({ code, reason: 'email_invalid', fix: `${what} ${fix}` })
}

/** An email of Nodemailer as the API takes it, or an error that says what it does not take. */
export async function messageOf(mail: Mail, category: string): Promise<Read> {
  const given = mail.data
  for (const [field, fix] of Object.entries(NOT_TAKEN))
    if (given[field]) throw wrong(`The API has no field for \`${field}\`.`, fix)
  // Read before `normalize`, which writes an id of its own over a missing one and fills in types.
  const found = headed(given)
  const messageId = typeof given.messageId === 'string' ? given.messageId : found.messageId
  const checked = filesOf(given.attachments).map(checkedFile)

  const data = await new Promise<Record<string, unknown>>((done, fail) => {
    mail.normalize((error, read) => (error ? fail(error) : done(read)))
  })
  const { html, files } = steady(
    textOf(data.html),
    filesOf(data.attachments).map((file, at) => fileOf(file, checked[at] ?? {})),
  )
  const text = textOf(data.text)
  if (html === undefined && text === undefined) throw wrong('It has no words.', 'Give a `text` or an `html`.')

  const message = withoutEmpty({
    channel: 'email',
    to: recipient(data.to),
    cc: people(data.cc),
    bcc: people(data.bcc),
    from: single(data.from, 'from'),
    reply_to: single(data.replyTo, 'replyTo'),
    subject: data.subject,
    html,
    text,
    category: found.category ?? category,
    headers: found.headers,
    tags: found.tags,
    attachments: files,
  })
  return { message, key: found.key, messageId, envelope: mail.message.getEnvelope() }
}

const flat = (given: unknown): Address[] =>
  [given]
    .flat()
    .filter((one): one is Address => typeof one === 'object' && one !== null)
    .flatMap((one) => (one.group ? flat(one.group) : one.address ? [one] : []))

const people = (given: unknown): string[] => flat(given).map(({ address }) => address as string)

function recipient(to: unknown): string {
  const [first, ...others] = people(to)
  if (first === undefined) throw wrong('It has nobody in `to`.', 'Put one address in `to`.', 'EENVELOPE')
  if (others.length > 0)
    throw wrong(
      `It has ${others.length + 1} people in \`to\`.`,
      'The API takes one. Put the others in `cc` if everybody may see who got it. If not, call `sendMail` once for each person.',
      'EENVELOPE',
    )
  return first
}

function single(given: unknown, field: string): string | undefined {
  const [first, ...others] = flat(given)
  if (others.length > 0)
    throw wrong(`It has ${others.length + 1} addresses in \`${field}\`.`, 'The API takes one.', 'EENVELOPE')
  if (first === undefined) return undefined
  if (!first.name) return first.address
  // A name with a sign of its own goes in quotes.
  const plain = /^[^"\\(),.:;<>@[\]]+$/.test(first.name)
  return `${plain ? first.name : `"${first.name.replace(/["\\]/g, '\\$&')}"`} <${first.address}>`
}

/** The words of `html` or `text`. After `normalize` an empty one still stands in its wrapping. */
function textOf(given: unknown): string | undefined {
  return typeof given === 'string' && given !== '' ? given : undefined
}

type Headed = {
  headers: Record<string, string>
  tags: { name: string; value: string }[]
  key: string | undefined
  category: string | undefined
  messageId: string | undefined
}

/** The headers of an email. Those that start with `X-Galantis-` are for us, so they do not travel. */
function headed(data: Record<string, unknown>): Headed {
  const found: Headed = { headers: {}, tags: [], key: undefined, category: undefined, messageId: undefined }
  const pairs = pairsOf(data.headers)
  if (data.inReplyTo) pairs.push(['In-Reply-To', data.inReplyTo])
  if (data.references) pairs.push(['References', [data.references].flat().join(' ')])
  const priority = String(data.priority ?? '').toLowerCase()
  if (priority === 'high' || priority === 'low') pairs.push(['Importance', priority])

  const seen = new Set<string>()
  for (const [name, given] of pairs) {
    if (given === undefined || given === null) continue
    const small = name.toLowerCase()
    const value = valueOf(name, given)
    if (seen.has(small)) throw wrong(`The header \`${name}\` stands twice.`, 'Give each header once.')
    seen.add(small)
    if (small === 'message-id') found.messageId = value
    else if (small === OUR_KEY) {
      if (!/^[!-~]{8,128}$/.test(value))
        throw wrong(
          'The `X-Galantis-Idempotency-Key` has another form than the API takes.',
          'Give 8 to 128 letters, digits and signs, with no space, such as `order-1001-shipped`.',
        )
      found.key = value
    } else if (small === OUR_CATEGORY) found.category = value
    else if (small.startsWith(OUR_TAG)) found.tags.push({ name: name.slice(OUR_TAG.length), value })
    else if (small.startsWith(OURS))
      throw wrong(
        `\`${name}\` is no header of this package.`,
        'It knows `X-Galantis-Idempotency-Key`, `X-Galantis-Category` and `X-Galantis-Tag-<name>`.',
      )
    else found.headers[name] = value
  }
  return found
}

function pairsOf(headers: unknown): [string, unknown][] {
  if (typeof headers !== 'object' || headers === null) return []
  if (Array.isArray(headers)) return headers.map(({ key, value }) => [String(key), value])
  return Object.entries(headers)
}

function valueOf(name: string, given: unknown): string {
  const [first, ...others] = [given].flat()
  if (others.length > 0)
    throw wrong(`The header \`${name}\` has ${others.length + 1} values.`, 'The API takes one.')
  const value = typeof first === 'object' && first !== null ? (first as { value?: unknown }).value : first
  if ((typeof value !== 'string' && typeof value !== 'number') || value === '')
    throw wrong(`The header \`${name}\` has no text.`, 'Give it one line of text, or leave it out.')
  return String(value)
}

type File = {
  filename?: string | false
  content?: unknown
  encoding?: string
  contentType?: string | false
  contentDisposition?: string
  cid?: string
  raw?: unknown
  headers?: unknown
}

const filesOf = (given: unknown): File[] => [given ?? []].flat() as File[]

/** What a file says of itself before `normalize` fills in a type that it guessed from the name. */
function checkedFile(file: File, at: number): { type?: string | undefined } {
  const name = file.filename ? `\`${file.filename}\`` : `Attachment ${at + 1}`
  for (const field of ['raw', 'headers'] as const)
    if (file[field] !== undefined)
      throw wrong(`${name} has \`${field}\`, and the API has no field for it.`, 'Give `filename` and `content`.')
  return { type: file.contentType || undefined }
}

function fileOf(file: File, { type }: { type?: string | undefined }): Message {
  const { filename, content, encoding, cid } = file
  // `normalize` gives what it read as base64, and leaves a plain text as it was.
  const bytes = typeof content === 'string' && encoding !== 'base64' ? Buffer.from(content).toString('base64') : content
  if (typeof bytes !== 'string' || bytes === '')
    throw wrong(`\`${filename}\` is empty.`, 'Give the file in `content`, or where it is in `path`.')
  return withoutEmpty({ filename, content: bytes, content_type: type, content_id: cid })
}

/** The name `attachDataUrls` gives a picture that stood in the html. It is another one on every call. */
const MADE_UP = /^[0-9a-f]{20}@localhost$/

/** Names such a picture by what it holds, so an email that is sent again has the same bytes. */
function steady(html: string | undefined, files: Message[]): { html: string | undefined; files: Message[] } {
  const seen = new Set<string>()
  const kept = files.filter((file) => {
    const madeUp = String(file.content_id ?? '')
    if (!MADE_UP.test(madeUp)) return true
    const name = createHash('sha256').update(String(file.content)).digest('hex').slice(0, 20)
    html = html?.replaceAll(`cid:${madeUp}`, `cid:${name}`)
    file.content_id = name
    // The same picture twice in the html is one file.
    return !seen.has(name) && seen.add(name)
  })
  return { html, files: kept }
}

function withoutEmpty(fields: Message): Message {
  return Object.fromEntries(
    Object.entries(fields).filter(
      ([, value]) =>
        value !== undefined &&
        value !== null &&
        value !== '' &&
        !(typeof value === 'object' && Object.keys(value).length === 0),
    ),
  )
}
