import { fetchDirect, normalizeConfig } from './fetch-source.mjs'

// OPTIONAL fallback provider: registers the anonymous HTTP(S)+PDF fetcher on the
// host `web` service.
//
// This row is deliberately NOT mounted by `agent.cordis.yml`: the host owns
// provider selection and normally mounts a fetch provider already. Mount it
// only on a deployment whose host mounts no fetch provider at all. Because the
// provider registry is process-scoped, a registration that races an existing
// one is treated as reuse rather than a mount failure.
//
// The transport and PDF extraction live in `./fetch-source.mjs`, shared with the
// standard-first coordinator path, so this file holds only the provider shape.

export const name = 'research-web-fetch'
export const inject = ['web']

export class ResearchFetchProvider {
  constructor(config = {}) {
    this.id = 'research-http-pdf'
    this.config = normalizeConfig(config)
  }

  available() {
    return typeof fetch === 'function'
  }

  async fetch(request, upstreamSignal) {
    const result = await fetchDirect(request.url, this.config, { signal: upstreamSignal })
    return {
      url: result.url,
      statusCode: result.statusCode,
      body: { kind: result.kind === 'html' ? 'html' : 'text', content: result.content },
      truncated: result.truncated,
    }
  }
}

export function apply(ctx, config = {}) {
  const resolved = normalizeConfig(config)
  const web = ctx.get('web')
  if (!web) throw new Error('web service is required')
  // A preset can mount beside an already-mounted provider; the registry is
  // process-scoped, so reuse the installed one instead of failing the mount.
  try {
    web.registerFetchProvider(new ResearchFetchProvider(resolved))
  } catch (error) {
    if (error?.code === 'WEB_DUPLICATE_PROVIDER' || String(error?.message ?? '').includes('already registered')) return
    throw error
  }
}
