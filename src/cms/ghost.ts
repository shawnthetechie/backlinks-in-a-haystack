import { createHmac } from 'node:crypto'
import { callJson, ServiceError } from '../http.ts'
import { CannotEdit, type Cms, slugOf } from './index.ts'

type GhostPost = { id: string; updated_at: string; lexical: string | null }

/** Ghost 5 or newer, through the Admin API and the key of a custom integration. */
export function ghost({ adminUrl, key }: { adminUrl: string; key: string }): Cms {
  const [id, secret] = key.split(':')
  if (!id || !secret) throw new Error('A Ghost Admin API key looks like "id:secret"')

  function call<T>(path: string, method = 'GET', json?: unknown): Promise<T> {
    const now = Math.floor(Date.now() / 1000)
    const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')
    const unsigned = `${encode({ alg: 'HS256', typ: 'JWT', kid: id })}.${encode({ iat: now, exp: now + 300, aud: '/admin/' })}`
    const signature = createHmac('sha256', Buffer.from(secret!, 'hex')).update(unsigned).digest('base64url')
    return callJson<T>('Ghost', `${adminUrl.replace(/\/$/, '')}/ghost/api/admin/${path}`, {
      method, json, headers: { authorization: `Ghost ${unsigned}.${signature}`, 'accept-version': 'v5.0' },
    }).catch((error) => {
      if (!(error instanceof ServiceError && [401, 403].includes(error.status))) throw error
      // Ghost's own hosting may forward /ghost to an address of its own, and the key gets lost on the way.
      throw new Error(`${error.message}. If the key is right and Ghost's editor isn't at the same address as your site, set "admin_url" to the editor's address`)
    })
  }

  /** `path` is "posts/<id>" or "posts/slug/<slug>", and the same for pages. */
  async function open(path: string): Promise<{ kind: string; post: GhostPost } | null> {
    const kind = path.split('/')[0]!
    const answer = await call<Record<string, GhostPost[]>>(`${path}/?formats=lexical`).catch((error) => {
      if (error instanceof ServiceError && error.status === 404) return null
      throw error
    })
    const post = answer?.[kind]?.[0]
    return post ? { kind, post } : null
  }

  return {
    async load(pageUrl, id) {
      const slug = encodeURIComponent(slugOf(pageUrl))
      const found = (id && await open(id)) || await open(`posts/slug/${slug}`) || await open(`pages/slug/${slug}`)
      if (!found) throw new CannotEdit(`Ghost has no post with the address ${pageUrl}`)
      const { kind, post } = found
      if (!post.lexical) throw new CannotEdit(`${pageUrl} is in Ghost's old format. Open it in the Ghost editor and save it once, then try again.`)
      return { id: `${kind}/${post.id}`, format: 'lexical', raw: post.lexical, version: post.updated_at }
    },

    async save(post, raw) {
      const kind = post.id.split('/')[0]!
      // Ghost itself refuses the save when updated_at is not the latest, but it only knows whole seconds.
      if ((await open(post.id))?.post.lexical !== post.raw) throw new Error('The post was edited in the meantime')
      await call(`${post.id}/?save_revision=true`, 'PUT', { [kind]: [{ lexical: raw, updated_at: post.version }] })
      return null
    },
  }
}
