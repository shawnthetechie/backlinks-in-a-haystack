import { callJson, reach, ServiceError } from '../http.ts'
import { samePage } from '../web/url.ts'
import { CannotEdit, type Cms, slugOf } from './index.ts'

type WpPost = {
  id: number
  link: string
  modified_gmt: string
  /** Missing when the post type has no editor. */
  content?: { raw?: string }
  _links?: Record<string, unknown>
}
type Settings = { siteUrl: string; username: string; password: string }

const FIELDS = 'context=edit&_fields=id,link,modified_gmt,content,_links'

/** Self-hosted WordPress 5.6 or newer, through its REST API and an application password. */
export function wordpress({ siteUrl, username, password }: Settings): Cms {
  const headers = { authorization: `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}` }
  const call = <T>(url: string, json?: unknown) => callJson<T>('WordPress', url, { headers, json })
  const open = (url: string) => call<WpPost>(`${url}${url.includes('?') ? '&' : '?'}${FIELDS}`)

  async function apiRoot(): Promise<string> {
    const { headers } = await reach('WordPress', siteUrl, { method: 'HEAD' })
    const root = /<([^>]+)>;\s*rel="https:\/\/api\.w\.org\/"/.exec(headers.get('link') ?? '')?.[1]
    return root ?? new URL('/wp-json/', siteUrl).href
  }

  /** Joins a path to the API root, which is ".../wp-json/" or, without pretty links, "/index.php?rest_route=/". */
  function at(root: string, path: string, query = ''): string {
    const url = new URL(root)
    if (url.searchParams.has('rest_route')) url.searchParams.set('rest_route', `/${path}`)
    else url.pathname = `${url.pathname.replace(/\/$/, '')}/${path}`
    for (const [name, value] of new URLSearchParams(query)) url.searchParams.set(name, value)
    return url.href
  }

  async function findPost(pageUrl: string): Promise<{ url: string; post: WpPost }> {
    const slug = slugOf(pageUrl)
    const root = await apiRoot()
    const types = await call<Record<string, { rest_base: string; rest_namespace?: string }>>(at(root, 'wp/v2/types', 'context=edit'))
    const bases = Object.entries(types)
      .filter(([name]) => !/^(attachment|nav_menu_item|wp_)/.test(name))
      .map(([, type]) => `${type.rest_namespace ?? 'wp/v2'}/${type.rest_base}`)
    for (const base of bases) {
      const posts = await call<WpPost[]>(at(root, base, `slug=${encodeURIComponent(slug)}&${FIELDS}`)).catch((error) => {
        // Some plugins register types this account can't list. Those are not the post.
        if (error instanceof ServiceError && [400, 403, 404].includes(error.status)) return []
        throw error
      })
      const post = posts.find((candidate) => samePage(candidate.link, pageUrl))
      if (post) return { url: at(root, `${base}/${post.id}`), post }
    }
    throw new CannotEdit(`WordPress has no post with the address ${pageUrl}`)
  }

  return {
    async load(pageUrl, id) {
      const known = id && await open(id).catch((error) => {
        if (error instanceof ServiceError && error.status === 404) return null
        throw error
      })
      const { url, post } = id && known ? { url: id, post: known } : await findPost(pageUrl)
      if (!post.content) throw new CannotEdit(`WordPress keeps the text of ${pageUrl} outside its editor`)
      if (post.content.raw === undefined) throw new CannotEdit(`The WordPress user "${username}" may not edit ${pageUrl}`)
      // The rights listed for the user say yes even where WordPress says no, on a network of sites for example. The post itself tells the truth.
      if (!post._links?.['wp:action-unfiltered-html']) {
        throw new CannotEdit(`WordPress would strip embeds and forms from ${pageUrl} when "${username}" saves it. That takes an Editor or Administrator, on a network of sites a Super Admin.`)
      }
      return { id: url, format: 'html', raw: post.content.raw, version: post.modified_gmt }
    },

    async save(post, raw) {
      const current = await open(post.id)
      if (current.modified_gmt !== post.version || current.content?.raw !== post.raw) throw new Error('The post was edited in the meantime')
      const saved = await call<WpPost>(post.id, { content: raw })
      if (saved.content?.raw !== raw) {
        throw new CannotEdit(`WordPress changed the text of ${saved.link} while saving it. Compare it with the previous version under Revisions.`)
      }
      return null
    },
  }
}
