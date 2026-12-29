import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { RegulationStatus } from '@/privacy/regulation-service'

const { deleteUsers, sleep } = vi.hoisted(() => ({ deleteUsers: vi.fn(), sleep: vi.fn() }))

vi.mock('workflow', () => ({
  sleep,
  getWorkflowMetadata: () => ({ workflowRunId: 'wrun_test' }),
}))
vi.mock('@/integrations', () => ({ privacyRegulationService: { deleteUsers } }))

const subjectIds = ['user_12345']

function result(status: RegulationStatus) {
  return { status, destinations: [{ name: 'bigquery', status }] }
}

describe('finishRegulationWorkflow', () => {
  let finishRegulationWorkflow: (typeof import('../finish-regulation'))['finishRegulationWorkflow']

  // Test files share one module cache, so load the workflow afresh to get the mocks above.
  beforeEach(async () => {
    vi.resetAllMocks()
    vi.resetModules()
    ;({ finishRegulationWorkflow } = await import('../finish-regulation'))
  })

  afterAll(() => {
    vi.resetModules()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('waits, then repeats the same deletion until it finishes', async () => {
    deleteUsers.mockResolvedValueOnce(result('RUNNING')).mockResolvedValueOnce(result('FINISHED'))

    await finishRegulationWorkflow(subjectIds)

    expect(sleep.mock.calls).toEqual([['30m'], ['30m']])
    expect(deleteUsers.mock.calls).toEqual([[subjectIds], [subjectIds]])
    expect(sleep.mock.invocationCallOrder[0]).toBeLessThan(deleteUsers.mock.invocationCallOrder[0])
  })

  it('keeps going after an attempt that throws', async () => {
    deleteUsers.mockRejectedValueOnce(new Error('timed out')).mockResolvedValueOnce(result('FINISHED'))

    await finishRegulationWorkflow(subjectIds)

    expect(deleteUsers).toHaveBeenCalledTimes(2)
  })

  it('fails the run and logs its id, not the subjects, when the deletion never finishes', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    deleteUsers.mockResolvedValue(result('RUNNING'))

    await expect(finishRegulationWorkflow(subjectIds)).rejects.toThrow('did not finish after 6 retries')

    expect(deleteUsers).toHaveBeenCalledTimes(6)
    expect(consoleError).toHaveBeenCalledExactlyOnceWith(
      'Privacy regulation did not finish; giving up',
      expect.objectContaining({ workflowRunId: 'wrun_test', attempts: 6 })
    )
    expect(JSON.stringify(consoleError.mock.calls)).not.toContain('user_12345')
  })
})
