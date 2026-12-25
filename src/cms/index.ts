import type { PostFormat } from './insert.ts'

/** The source of one post, as its editor stores it. */
export type PostSource = {
  /** Whatever the adapter needs to find the post again. */
  id: string
  format: PostFormat
  raw: string
  /** Changes whenever the post is saved, so that nobody's edit is overwritten. */
  version: string
}

/** What still has to happen before a saved change is public. */
export type StillToDo = { note: string; needsOwner: boolean }

export interface Cms {
  /** Finds the post behind a page. `id` is known when the post was edited before. Its address may have changed since. */
  load(pageUrl: string, id?: string): Promise<PostSource>
  /** Saves `raw` as the new text, if nobody changed the post since `load`. Null means that it's public now. */
  save(post: PostSource, raw: string, reason: string): Promise<StillToDo | null>
}

/** The post can't be edited by this tool, and trying again won't help. The message says what to do. */
export class CannotEdit extends Error {}

/** The last part of a post's address, which every editor uses as its name: "on-call" for https://acme.com/blog/on-call/ */
export function slugOf(pageUrl: string): string {
  const slug = new URL(pageUrl).pathname.split('/').filter(Boolean).at(-1)
  if (!slug) throw new CannotEdit(`${pageUrl} is a front page, not a post`)
  try {
    return decodeURIComponent(slug)
  } catch {
    return slug
  }
}
