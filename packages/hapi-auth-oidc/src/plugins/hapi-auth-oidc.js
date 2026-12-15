import Joi from 'joi'
import Boom from '@hapi/boom'
import { postLogin, preLogin } from '../oidc/flow.js'
import * as refresh from '../oidc/refresh.js'
import * as Hoek from '@hapi/hoek'
import { createOidcConfig } from '../oidc/client-config.js'
import * as openid from 'openid-client'
import { URL } from 'node:url'

/**
 * Hapi plugin providing OIDC authentication with PKCE support.
 * Handles pre-login (redirect to OIDC provider) and post-login (callback) flows.
 * Optionally decorates requests with a token validation and refresh method.
 */
export const hapiAuthOidcPlugin = {
  name: 'hapi-auth-oidc',
  /**
   * Registers the plugin with a Hapi server.
   *
   * @param {import('@hapi/hapi').Server} server - Hapi server instance
   * @param {Object} options - Plugin configuration options
   * @param {string} [options.strategyName='hapi-auth-oidc'] - Name of the auth strategy
   * @param {Object} options.oidc - OIDC configuration object
   * @param {Function} options.oidc.getOidcConfig - Async function returning OIDC client config
   * @param {string} options.oidc.scope - Default scope for token requests
   * @param {string} options.oidc.loginCallbackUri - Relative redirect URI for post-login e.g. /auth/callback
   * @param {string} options.oidc.responseMode - OIDC response mode controlling how the auth response is returned to
   * the redirect URI. If null, response_mode is omitted as a parameters in the auth request.
   * @param {string} options.oidc.externalBaseUrl - Base URL for server to build absolute URLs
   * @param {string} [options.oidc.defaultPostLoginUri='/'] - Default URI to redirect after login
   * @param {boolean} [options.oidc.enableRefreshDecoration=true] - Whether to decorate request with token refresh method
   * @param {number} [options.oidc.earlyRefreshMs=60000] - Time in ms to refresh token early
   * @param {string} [options.cookie='hapi-auth-oidc'] - Cookie name for storing OIDC state
   * @param {Object} options.cookieOptions - Cookie options for Iron encryption and security
   */
  register: async function (server, options) {
    const opts = Joi.attempt(Hoek.clone(options), schema)
    const { oidc, cookie, cookieOptions } = opts
    const { discoveryUri, clientId, externalBaseUrl, earlyRefreshMs, scope } =
      oidc

    const discoveryRequestOptions = {
      ...(oidc.discoveryRequestOptions || {}),
      execute: [
        ...(oidc.discoveryRequestOptions?.execute ?? []),
        ...(oidc.useHttp ? [openid.allowInsecureRequests] : [])
      ]
    }

    const getOidcConfig = async (logger) =>
      await createOidcConfig({
        discoveryUri,
        clientId,
        authProvider: options.oidc.authProvider, // Hoek clone drops the private fields
        discoveryRequestOptions,
        logger
      })

    server.state(cookie, cookieOptions)

    const login = async function (request, h) {
      const logger = request?.logger ?? server?.logger
      const oidcConfig = await getOidcConfig(logger)
      try {
        return await preLogin({
          oidcConfig,
          opts,
          h,
          logger
        })
      } catch (e) {
        const details = errorDetails(e)
        logger?.error?.(
          e,
          `PreLogin Federated login failed${details ? `: ${details}` : ''}`
        )
        throw Boom.unauthorized(e.message)
      }
    }

    const callback = async function (request, h) {
      const logger = request?.logger ?? server?.logger
      const oidcConfig = await getOidcConfig(logger)
      try {
        const record = request.state[cookie]
        const codeVerifier = record?.codeVerifier
        const nonce = record?.nonce
        const state = record?.state

        // `currentUrl` must match the full external url, including hostname.
        const currentUrl = asExternalUrl(request.url, externalBaseUrl)

        // support form_post
        if (request.method.toUpperCase() === 'POST' && request.payload) {
          for (const [key, value] of Object.entries(request.payload)) {
            if (typeof value === 'string') {
              currentUrl.searchParams.set(key, value)
            }
          }
        }

        const credentials = await postLogin({
          codeVerifier,
          nonce,
          state,
          oidcConfig,
          currentUrl,
          logger
        })
        h.unstate(cookie)

        return credentials
      } catch (e) {
        const details = errorDetails(e)
        logger?.error?.(e, `Post login failed${details ? `: ${details}` : ''}`)
        throw Boom.unauthorized(e.message)
      }
    }

    const ensureValidToken = async function (request, token) {
      const logger = request?.logger ?? server?.logger
      return refresh.ensureValidToken(
        token,
        getOidcConfig,
        earlyRefreshMs,
        scope,
        logger
      )
    }

    server.expose('oidc', {
      login,
      callback,
      ensureValidToken
    })

    server.decorate('request', 'login', async function (h) {
      return server.plugins['hapi-auth-oidc'].oidc.login(this, h)
    })

    server.decorate('request', 'callback', async function (h) {
      return server.plugins['hapi-auth-oidc'].oidc.callback(this, h)
    })

    server.decorate('request', 'ensureValidToken', async function (token) {
      return server.plugins['hapi-auth-oidc'].oidc.ensureValidToken(this, token)
    })
  }
}

function errorDetails(err) {
  if (!err || typeof err !== 'object') {
    return ''
  }

  return [
    err.error,
    err.error_description,
    err.status ? `HTTP ${err.status}` : undefined
  ]
    .filter(Boolean)
    .join(' - ')
}

/**
 * Rewrites a URL so it appears as if it originated from an external base URL.
 *
 * The path, query string, and hash are preserved from the original URL,
 * while protocol, hostname, and port are taken from the external URL.
 **
 * @param {string | URL} url
 *   The original URL (or URL string) to rewrite.
 * @param {string | URL} external
 *   The external base URL providing protocol, hostname, and port.
 * @returns {URL}
 *   A new URL object using the external origin and original path.
 */
export function asExternalUrl(url, external) {
  const currentUrl = new URL(url)
  const externalUrl = new URL(external)

  currentUrl.protocol = externalUrl.protocol
  currentUrl.hostname = externalUrl.hostname
  currentUrl.port = externalUrl.port

  return currentUrl
}

const schema = Joi.object({
  oidc: Joi.object({
    discoveryUri: Joi.string().uri().required(),
    clientId: Joi.string().required(),
    useHttp: Joi.boolean().default(false),
    authProvider: Joi.object({
      getCredentials: Joi.function().arity(1).required(),
      type: Joi.string().required()
    })
      .unknown(true)
      .required(),
    discoveryRequestOptions: Joi.object().default({}),
    scope: Joi.string().required(),
    loginCallbackUri: Joi.string().uri({ relativeOnly: true }).required(),
    prompt: Joi.string()
      .valid('login', 'consent', 'select_account', 'none')
      .default('none'),
    responseMode: Joi.string()
      .valid('query', 'form_post', 'fragment')
      .allow(null)
      .default('form_post'),
    externalBaseUrl: Joi.string().uri().required(),
    defaultPostLoginUri: Joi.string().uri().optional().default('/'),
    earlyRefreshMs: Joi.number().integer().min(0).default(60_000)
  }).required(),
  cookie: Joi.string()
    .default('hapi-auth-oidc')
    .description('Name of the cookie'),
  cookieOptions: Joi.object({
    password: Joi.string()
      .min(32)
      .required()
      .description('Secret used for Iron encryption'),
    encoding: Joi.string()
      .valid('none', 'base64', 'base64json', 'iron')
      .default('iron')
      .description('Cookie encoding type'),
    path: Joi.string().default('/').description('Cookie path'),
    isSecure: Joi.boolean()
      .default(true)
      .description('Send cookie over HTTPS only'),
    isHttpOnly: Joi.boolean()
      .default(true)
      .description('Cookie not accessible via client-side JS'),
    isSameSite: Joi.string()
      .valid('Strict', 'Lax', 'None')
      .default('None')
      .description('SameSite cookie policy'),
    ttl: Joi.number()
      .integer()
      .min(0)
      .optional()
      .description('Time-to-live in milliseconds'),
    domain: Joi.string().optional().description('Cookie domain'),
    ignoreErrors: Joi.boolean()
      .default(true)
      .description('Ignore encoding errors'),
    clearInvalid: Joi.boolean()
      .default(true)
      .description('Automatically clear invalid cookies')
  }).required()
})
