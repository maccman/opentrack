import { createRegulationRequestSchema } from '@app/spec'
import { defineEventHandler, readBody } from 'h3'
import { start } from 'workflow/api'

import { privacyRegulationService } from '@/integrations'
import type { RegulationService } from '@/privacy/regulation-service'
import { validatePrivacyAuthorization } from '@/utils/privacy-auth'
import { finishRegulationWorkflow } from '@/workflows/finish-regulation'

/** Segment regulation types that need a suppression list, which OpenTrack intentionally does not keep. */
const STATEFUL_REGULATION_TYPES = new Set([
  'SUPPRESS_WITH_DELETE',
  'SUPPRESS_ONLY',
  'UNSUPPRESS',
  'DELETE_INTERNAL',
  'SUPPRESS_WITH_DELETE_INTERNAL',
  'DELETE_ARCHIVE_ONLY',
])

type PrivacyRegulator = Pick<RegulationService, 'deleteUsers'>

/** Hands an unfinished deletion to a durable background retry. */
type FinishLater = (subjectIds: string[]) => Promise<unknown>

/**
 * POST /internal/v1/regulations
 *
 * Executes a DELETE_ONLY regulation, modeled on Segment's Deletion and
 * Suppression API. A deletion that cannot finish now is accepted as RUNNING and
 * retried in the background, so callers send it once. See the README for the
 * contract. Exported as a factory so route tests can inject its dependencies.
 */
export function createRegulationsHandler(regulationService: PrivacyRegulator, finishLater: FinishLater) {
  return defineEventHandler(async (event) => {
    const authorization = validatePrivacyAuthorization(event.node.req.headers.authorization)
    if (authorization === 'misconfigured') {
      event.node.res.statusCode = 503
      return { error: 'Privacy regulations are not configured', type: 'configuration_error' }
    }
    if (authorization === 'unauthorized') {
      event.node.res.statusCode = 401
      event.node.res.setHeader('WWW-Authenticate', 'Bearer')
      return { error: 'Unauthorized', type: 'authentication_error' }
    }

    const contentType = event.node.req.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase()
    if (contentType !== 'application/json') {
      event.node.res.statusCode = 415
      return { error: 'Content-Type must be application/json', type: 'validation_error' }
    }

    let body: unknown
    try {
      body = await readBody(event)
    } catch {
      event.node.res.statusCode = 400
      return { error: 'Invalid request body', type: 'validation_error' }
    }

    const regulationType =
      body && typeof body === 'object' && 'regulationType' in body ? body.regulationType : undefined
    if (typeof regulationType === 'string' && STATEFUL_REGULATION_TYPES.has(regulationType)) {
      event.node.res.statusCode = 400
      return {
        error: 'OpenTrack keeps no suppression list and supports only DELETE_ONLY regulations',
        type: 'not_supported_error',
      }
    }

    const validation = createRegulationRequestSchema.safeParse(body)
    if (!validation.success) {
      event.node.res.statusCode = 400
      return { error: 'Invalid request body', type: 'validation_error' }
    }

    try {
      const result = await regulationService.deleteUsers(validation.data.subjectIds)
      const response = {
        regulationType: validation.data.regulationType,
        subjectType: validation.data.subjectType,
        status: result.status,
        destinations: result.destinations,
      }

      if (result.status === 'FINISHED') {
        return response
      }
      if (result.status === 'NOT_SUPPORTED') {
        event.node.res.statusCode = 501
        return response
      }

      // RUNNING, FAILED and PARTIAL_SUCCESS all become RUNNING: OpenTrack has
      // taken over the retries, and `destinations` still says which ones failed.
      await finishLater(validation.data.subjectIds)
      event.node.res.statusCode = 202
      return { ...response, status: 'RUNNING' as const }
    } catch (error) {
      console.error('Privacy regulation failed', {
        errorType: error instanceof Error ? error.constructor.name : typeof error,
      })
      event.node.res.statusCode = 503
      return { error: 'Privacy regulations are temporarily unavailable', type: 'service_unavailable' }
    }
  })
}

export default createRegulationsHandler(privacyRegulationService, (subjectIds) =>
  start(finishRegulationWorkflow, [subjectIds])
)
