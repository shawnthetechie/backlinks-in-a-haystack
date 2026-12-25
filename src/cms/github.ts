import { callJson, callText, ServiceError } from '../http.ts'
import { CannotEdit, type Cms, type PostSource, slugOf } from './index.ts'

type Settings = {
  /** "owner/name" */
  repo: string
  /** Where a post lives, with {slug} for the last part of its address: "content/blog/{slug}.md" */
  path: string
  token: string
  branch?: string | undefined
  /** False commits straight to the branch. */
  pullRequest: boolean
}

/** Sites whose posts are Markdown files on GitHub. */
export function github({ repo, path, token, branch, pullRequest }: Settings): Cms {
  const api = `https://api.github.com/repos/${repo}`
  const headers = { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' }
  const call = <T>(route: string, method = 'GET', json?: unknown) => callJson<T>('GitHub', `${api}${route}`, { method, headers, json })
  const fileRoute = (file: string) => `/contents/${file.split('/').map(encodeURIComponent).join('/')}`
  const baseBranch = async () => branch ?? (await call<{ default_branch: string }>('')).default_branch

  return {
    async load(pageUrl, id) {
      const wanted = path.replaceAll('{slug}', slugOf(pageUrl).replace(/\.html?$/, ''))
      const candidates = [...new Set([wanted, wanted.replace(/\.mdx?$/, '.md'), wanted.replace(/\.mdx?$/, '.mdx')])]
      const base = await baseBranch()
      const read = <T>(file: string) => call<T>(`${fileRoute(file)}?ref=${encodeURIComponent(base)}`).catch((error) => {
        if (error instanceof ServiceError && error.status === 404) return null
        throw error
      })
      const open = async (file: string): Promise<PostSource | null> => {
        const found = await read<{ content: string; sha: string }>(file)
        if (!found) return null
        const bytes = Buffer.from(found.content, 'base64')
        const raw = bytes.toString('utf8')
        if (!Buffer.from(raw, 'utf8').equals(bytes)) throw new CannotEdit(`${file} is not saved as UTF-8, so its accents would be lost`)
        return { id: file, format: 'markdown', raw, version: found.sha }
      }
      for (const file of [...(id ? [id] : []), ...candidates]) {
        const post = await open(file)
        if (post) return post
      }
      // Jekyll puts the date in front of the name: _posts/2026-12-01-on-call.md
      const inFolder = await read<{ path: string }[]>(wanted.split('/').slice(0, -1).join('/')) ?? []
      const sameName = inFolder.map(({ path }) => path).filter((path) => candidates.includes(path.replace(/\d{4}-\d\d-\d\d-(?=[^/]*$)/, '')))
      // Yearly reviews share their name, and then the date in the address tells them apart. Some addresses have no day.
      const fromThen = (length: number) => sameName.filter((path) => pageUrl.includes(`/${/\d{4}-\d\d-\d\d(?=-[^/]*$)/.exec(path)?.[0].slice(0, length).replaceAll('-', '/')}/`))
      const [dated, another] = sameName.length < 2 ? sameName : [fromThen(10), fromThen(7)].find(({ length }) => length) ?? sameName
      if (another) throw new CannotEdit(`${repo} has several posts with this name: ${sameName.join(', ')}`)
      const post = dated && await open(dated)
      if (post) return post
      throw new CannotEdit(`${repo} has no file ${candidates.join(' or ')}. Check "path" in the config, and that the token may read this repository.`)
    },

    async save(post, raw, reason) {
      const base = await baseBranch()
      // GitHub itself refuses the commit when sha is not the file's latest version.
      const commitTo = (target: string) => call(fileRoute(post.id), 'PUT', { message: reason, content: Buffer.from(raw, 'utf8').toString('base64'), sha: post.version, branch: target })
      if (!pullRequest) {
        await commitTo(base).catch(async (error) => {
          // An answer can get lost after the commit was made.
          const now = await call<{ content: string }>(`${fileRoute(post.id)}?ref=${encodeURIComponent(base)}`)
          if (Buffer.from(now.content, 'base64').toString('utf8') !== raw) throw error
        })
        return { note: `The change is committed to ${base} and shows up once your site has been built.`, needsOwner: false }
      }
      const { object } = await call<{ object: { sha: string } }>(`/git/ref/heads/${base}`)
      const proposal = `haystack/${post.id.split('/').at(-1)!.replace(/\.mdx?$/, '').replace(/[^\w-]+/g, '-')}-${crypto.randomUUID().slice(0, 8)}`
      await call('/git/refs', 'POST', { ref: `refs/heads/${proposal}`, sha: object.sha })
      try {
        await commitTo(proposal)
        const { html_url } = await call<{ html_url: string }>('/pulls', 'POST', { title: reason, head: proposal, base, body: 'Opened by backlinks-in-a-haystack.' })
        return { note: `Merge ${html_url} to publish the change.`, needsOwner: true }
      } catch (error) {
        // Leaves no empty branch behind. If that fails as well, the first problem is the one worth reporting.
        await callText('GitHub', `${api}/git/refs/heads/${proposal}`, { method: 'DELETE', headers }).catch(() => {})
        throw error
      }
    },
  }
}
