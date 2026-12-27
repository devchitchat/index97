import { discoverRoutes } from './router.js'
import { dispatch } from './handler.js'
import { render } from './template.js'
import { injectHmrScript, createSseResponse, createWatcher, hmrClientFile } from './hot-reload.js'
import { findLayout, findLayoutData, applyLayout } from './layout.js'
import { rewriteFormMethods, resolveMethod } from './forms.js'
import { renderMarkdown } from './markdown.js'
import { resolveIncludes } from './partials.js'
import { findErrorPage, renderErrorPage, renderDefaultErrorPage } from './errors.js'
import path from 'node:path'

// Render layout data into the layout template BEFORE injecting page content.
// This prevents second-order template injection: user-controlled content (markdown,
// DB values) inserted via {{{raw}}} is never passed through render() with layout data,
// so {{session.email}} inside a blog post won't resolve against real session state.
// Mask used to protect {{content}} from being consumed by render() during the
// layout-data pass. {{slot:...}} is safe — render()'s regex only matches [\w.]+
// so the colon stops it matching slot tokens.
const CONTENT_MASK = '\x00content\x00'

async function applyLayoutWithData(pageHtml, layoutPath, req) {
  const layoutHtml = await Bun.file(layoutPath).text()
  const dataPath = await findLayoutData(layoutPath)
  let resolvedLayout = layoutHtml
  if (dataPath) {
    const mod = await import(dataPath)
    if (mod.data) {
      const layoutData = await mod.data(req)
      // Mask {{content}} so render() doesn't resolve it to '' before applyLayout
      // can inject the page. Restore it after so applyLayout finds the placeholder.
      const masked = layoutHtml.replace('{{content}}', CONTENT_MASK)
      resolvedLayout = render(masked, layoutData).replace(CONTENT_MASK, '{{content}}')
    }
  }
  return applyLayout(pageHtml, resolvedLayout)
}

function finalizeHtml(html, dev, prefix = '') {
  html = rewriteFormMethods(html)
  if (dev) html = injectHmrScript(html, prefix)
  return html
}

const DEFAULT_CSP = "default-src 'self'; style-src 'self'; script-src 'self'"

function buildSecurityHeaders(dev = false, {
  csp,
  permissionsPolicy = 'camera=(), microphone=(), geolocation=()',
} = {}) {
  return {
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'SAMEORIGIN',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    // HMR client is served as an external file (/__index97_hmr_client.js), so
    // script-src 'self' covers it — no unsafe-inline needed even in dev.
    'Content-Security-Policy': csp ?? DEFAULT_CSP,
    'Permissions-Policy': permissionsPolicy,
  }
}

function addSecurityHeaders(response, securityHeaders) {
  const headers = new Headers(response.headers)
  // Suppress Bun's default fingerprinting header
  headers.delete('Server')
  for (const [k, v] of Object.entries(securityHeaders)) {
    // Allow per-response Permissions-Policy / CSP override from handler routes
    if ((k === 'Permissions-Policy' || k === 'Content-Security-Policy') && headers.has(k)) continue
    headers.set(k, v)
  }
  return new Response(response.body, { status: response.status, headers })
}

async function resolveErrorResponse(status, message, notFoundPage, pagesDir, dev) {
  if (notFoundPage && status === 404) {
    if (await Bun.file(notFoundPage).exists()) {
      return renderErrorPage(notFoundPage, status, message, dev)
    }
  }
  const errorPage = await findErrorPage(status, pagesDir, pagesDir)
  if (errorPage) return renderErrorPage(errorPage, status, message, dev)
  return renderDefaultErrorPage(status)
}

function withErrorHandler(handler, pagesDir, dev, securityHeaders, notFoundPage) {
  return async (req) => {
    try {
      const response = await handler(req)
      if (response.status >= 400) {
        // Only substitute an HTML error page when the handler returned an HTML
        // response (or no content type). JSON/API responses must be passed through
        // unchanged so clients receive the correct status code, error body, and
        // headers (e.g. WWW-Authenticate on 401).
        const contentType = response.headers.get('Content-Type') ?? ''
        if (!contentType || contentType.includes('text/html')) {
          const errorPage = await findErrorPage(response.status, pagesDir, pagesDir)
          if (errorPage) return addSecurityHeaders(await renderErrorPage(errorPage, response.status, '', dev), securityHeaders)
        }
      }
      return addSecurityHeaders(response, securityHeaders)
    } catch (err) {
      console.error(err)
      const status = err.status ?? 500
      return addSecurityHeaders(await resolveErrorResponse(status, err?.message ?? '', notFoundPage, pagesDir, dev), securityHeaders)
    }
  }
}

/**
 * Discover routes from a pagesDir and return a Bun-compatible routes object,
 * with all route patterns optionally prefixed.
 *
 * Use this when composing multiple apps into a single server: call createRoutes()
 * for each app, merge the results, and pass them to createServer() via the
 * routes option.
 *
 * @param {object} options
 * @param {string}  options.pagesDir         - Directory to discover routes from
 * @param {string}  [options.prefix]         - URL prefix to prepend to every route pattern (e.g. '/chat')
 * @param {boolean} [options.dev]            - Enable dev mode (HMR injection)
 * @param {string}  [options.csp]            - Content-Security-Policy header value
 * @param {string}  [options.permissionsPolicy] - Permissions-Policy header value
 * @param {string}  [options.notFoundPage]   - Path to a custom 404 page
 * @returns {Promise<Record<string, Function>>} Bun route handlers keyed by URL pattern
 */
export async function createRoutes({
  pagesDir,
  prefix = '',
  dev = false,
  csp,
  permissionsPolicy = 'camera=(), microphone=(), geolocation=()',
  notFoundPage = null,
} = {}) {
  const securityHeaders = buildSecurityHeaders(dev, { csp, permissionsPolicy })
  const routes = await discoverRoutes(pagesDir)
  const bunRoutes = {}

  for (const route of routes) {
    const pattern = prefix + route.pattern

    if (route.kind === 'document') {
      bunRoutes[pattern] = withErrorHandler(async () => {
        const html = await Bun.file(route.filePath).text()
        return new Response(finalizeHtml(html, dev, prefix), { headers: { 'Content-Type': 'text/html; charset=utf-8' } })
      }, pagesDir, dev, securityHeaders, notFoundPage)
    } else if (route.kind === 'page') {
      bunRoutes[pattern] = withErrorHandler(async (req) => {
        req.basePath = prefix
        let html = await Bun.file(route.filePath).text()
        const jsPath = route.filePath.replace(/\.phtml$/, '.js')
        let data = {}
        if (await Bun.file(jsPath).exists()) {
          const mod = await import(jsPath)
          if (mod.data) data = await mod.data(Object.fromEntries(new URL(req.url).searchParams), req)
        }
        html = render(html, data)
        html = await resolveIncludes(html, data, pagesDir)
        const layoutPath = await findLayout(route.filePath, pagesDir)
        if (layoutPath) html = await applyLayoutWithData(html, layoutPath, req)
        return new Response(finalizeHtml(html, dev, prefix), { headers: { 'Content-Type': 'text/html; charset=utf-8' } })
      }, pagesDir, dev, securityHeaders)
    } else if (route.kind === 'markdown') {
      bunRoutes[pattern] = withErrorHandler(async (req) => {
        const src = await Bun.file(route.filePath).text()
        const { html: body, data } = renderMarkdown(src)
        const layoutPath = await findLayout(route.filePath, pagesDir)
        let html = body
        if (layoutPath) {
          const slots = Object.entries(data)
            .map(([k, v]) => `<template data-slot="${k}">${v}</template>`)
            .join('')
          html = await applyLayoutWithData(slots + body, layoutPath, req)
        }
        return new Response(finalizeHtml(html, dev, prefix), { headers: { 'Content-Type': 'text/html; charset=utf-8' } })
      }, pagesDir, dev, securityHeaders)
    } else if (route.kind === 'handler') {
      bunRoutes[pattern] = withErrorHandler(async (req) => {
        req.basePath = prefix
        const { method, req: resolvedReq } = await resolveMethod(req)
        resolvedReq.basePath = prefix
        const mod = await import(route.filePath)
        if (!mod[method]) return new Response('Method Not Allowed', { status: 405 })
        const { response, data } = await dispatch(mod[method], resolvedReq, route)
        if (response.headers.get('Content-Type')?.includes('text/html')) {
          let html = await response.text()
          html = await resolveIncludes(html, data, pagesDir)
          if (route.template) {
            const layoutPath = await findLayout(route.template, pagesDir)
            if (layoutPath) html = await applyLayoutWithData(html, layoutPath, req)
          }
          return new Response(finalizeHtml(html, dev, prefix), { status: response.status, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
        }
        return response
      }, pagesDir, dev, securityHeaders)
    }
  }

  return bunRoutes
}

export async function createServer({
  pagesDir = process.cwd(),
  port = 3000,
  dev = true,
  prefix = '',
  csp,
  permissionsPolicy = 'camera=(), microphone=(), geolocation=()',
  onShutdown = null,
  notFoundPage = null,
  ...serveOptions
} = {}) {
  // Normalize once: trim any trailing '/' so we can concatenate safely, but
  // keep '' for the "mounted at root" case. Consumers may pass '/foo' or '/foo/'.
  const normPrefix = prefix.replace(/\/+$/, '')
  const securityHeaders = buildSecurityHeaders(dev, { csp, permissionsPolicy })
  const bunRoutes = await createRoutes({ pagesDir, prefix: normPrefix, dev, csp, permissionsPolicy, notFoundPage })

  const { routes: extraRoutes = {}, ...restServeOptions } = serveOptions

  const publicDir = path.join(pagesDir, 'public')
  const resolvedPublicBase = path.resolve(publicDir)

  // Pre-computed HMR endpoints — always prefixed. hmr-client.js derives the
  // matching base from its own script src, so both sides agree.
  const hmrSsePath    = `${normPrefix}/__index97_hmr`
  const hmrClientPath = `${normPrefix}/__index97_hmr_client.js`

  if (createServer._prevServer) {
    createServer._prevServer.stop(true)
    createServer._prevServer = null
  }

  const server = Bun.serve({
    port,
    ...restServeOptions,
    routes: { ...extraRoutes, ...bunRoutes },
    async fetch(req) {
      const url = new URL(req.url)

      if (dev && url.pathname === hmrSsePath) {
        return createSseResponse()
      }

      if (dev && url.pathname === hmrClientPath) {
        return new Response(hmrClientFile, { headers: { 'Content-Type': 'application/javascript' } })
      }

      // Strip prefix from url.pathname before joining with publicDir so that
      // /todo-app/style.css → pages/public/style.css. Requests outside the
      // prefix (or bare) fall through to the 404.
      let publicRelative = url.pathname
      if (normPrefix) {
        if (publicRelative === normPrefix || publicRelative.startsWith(normPrefix + '/')) {
          publicRelative = publicRelative.slice(normPrefix.length) || '/'
        } else {
          publicRelative = null
        }
      }

      if (publicRelative != null) {
        // Bounds-check public file path to prevent directory traversal
        const resolvedPublicPath = path.resolve(path.join(publicDir, publicRelative))
        if (resolvedPublicPath.startsWith(resolvedPublicBase + path.sep)) {
          const publicFile = Bun.file(resolvedPublicPath)
          if (await publicFile.exists()) return addSecurityHeaders(new Response(publicFile), securityHeaders)
        }
      }

      return addSecurityHeaders(await resolveErrorResponse(404, 'Page not found', notFoundPage, pagesDir, dev), securityHeaders)
    }
  })

  createServer._prevServer = server

  if (dev) createWatcher(pagesDir)

  if (onShutdown) {
    const shutdown = () => onShutdown(server)
    if (createServer._prevShutdown) {
      process.off('SIGINT', createServer._prevShutdown)
      process.off('SIGTERM', createServer._prevShutdown)
    }
    createServer._prevShutdown = shutdown
    process.on('SIGINT', shutdown)
    process.on('SIGTERM', shutdown)
  }

  console.log(`\nindex97 running at ${server.url.href}`)
  return server
}
