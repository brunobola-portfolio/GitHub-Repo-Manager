import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, waitFor } from '@testing-library/react'

vi.mock('@/utils/api', async (orig) => ({ ...(await orig()), apiCall: vi.fn() }))
import { apiCall } from '@/utils/api'
import TargetConfigStep from '@/components/MigrationWizard/steps/TargetConfigStep'

const step = (source) => render(<TargetConfigStep source={{ sourceType: 'url', targetName: 'my-repo', ...source }} onChange={vi.fn()} orgs={[]} onStartImport={vi.fn()} />)
const sentBody = async () => {
    await waitFor(() => expect(apiCall).toHaveBeenCalled(), { timeout: 2000 })
    return JSON.parse(apiCall.mock.calls[0][1].body)
}

describe('TargetConfigStep — duplicate check', () => {
    beforeEach(() => { apiCall.mockReset(); apiCall.mockResolvedValue({ duplicates: { 'my-repo': true } }) })

    // The server rejects an empty owner with a 400, so with the personal account
    // selected an existing name was never flagged.
    it('leaves the owner out for the personal account', async () => {
        step({ targetOrg: '' })
        expect(await sentBody()).toEqual({ repos: ['my-repo'] })
    })

    it('sends the organization when one is chosen', async () => {
        step({ targetOrg: 'acme' })
        expect(await sentBody()).toEqual({ repos: ['my-repo'], targetOwner: 'acme' })
    })
})
