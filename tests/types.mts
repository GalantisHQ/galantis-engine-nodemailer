/* Held by `npm run typecheck` and never run: the types fit both majors of Nodemailer, with `require` and with `import`. */
import nodemailer from 'nodemailer'
import nodemailer10 from 'nodemailer-10'

import { galantis, type GalantisInfo } from '../dist/index.js'

const transport = galantis({ apiKey: process.env.GALANTIS_API_KEY, category: 'authentication' })
export const eleven: Promise<GalantisInfo> = nodemailer.createTransport(transport).sendMail({ to: 'ada@example.com' })
export const ten: Promise<GalantisInfo> = nodemailer10.createTransport(transport).sendMail({ to: 'ada@example.com' })

// @ts-expect-error: a category we do not have
galantis({ apiKey: 'gk_', category: 'news' })
