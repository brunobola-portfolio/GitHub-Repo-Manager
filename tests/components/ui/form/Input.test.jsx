import { describe, it, expect } from 'vitest'
import { render } from '@testing-library/react'
import { Search } from 'lucide-react'
import { Input } from '../../../../src/components/ui/form/Input.jsx'

/*
 * The input's backdrop-blur makes it a stacking context, and its translucent
 * fill painted over a leading icon that came before it in the DOM: every
 * search field showed no magnifier. jsdom cannot paint, so this pins the
 * order that fixes it; the 2026-12-08 review checked the result on screen.
 */
describe('Input — leading icon', () => {
    it('comes after the input so it paints above the field', () => {
        const { container } = render(<Input aria-label="Search" leadingIcon={Search} />)
        const input = container.querySelector('input')
        const icon = container.querySelector('svg')
        expect(icon).not.toBeNull()
        expect(input.compareDocumentPosition(icon) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    })

    it('leaves room for the icon', () => {
        const { container } = render(<Input aria-label="Search" leadingIcon={Search} />)
        expect(container.querySelector('input').className).toMatch(/\bpl-10\b/)
    })
})
