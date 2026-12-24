import { describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'

vi.mock('@/utils/api', async (orig) => ({ ...(await orig()), apiCall: vi.fn(() => new Promise(() => {})) }))
import { SystemSetup } from '@/components/Setup/SystemSetup'

describe('SystemSetup', () => {
    // The background is always dark. In the light theme the shared header and
    // buttons picked their light colours and could not be read on it.
    it('uses the dark colours whatever the theme', () => {
        const { container } = render(<SystemSetup onComplete={vi.fn()} />)
        expect(container.firstChild).toHaveClass('dark')
        expect(screen.getByRole('heading').closest('.dark')).not.toBeNull()
    })
})
