import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import { FocusOnMount } from '../../../src/components/ui/FocusOnMount'

describe('FocusOnMount', () => {
    it('takes focus when it appears, without joining the tab order', () => {
        render(<FocusOnMount data-testid="view"><button>First</button></FocusOnMount>)
        expect(screen.getByTestId('view')).toHaveFocus()
        expect(screen.getByTestId('view')).toHaveAttribute('tabindex', '-1')
    })

    it('does not take focus back when it re-renders', () => {
        const { rerender } = render(<FocusOnMount><button>First</button></FocusOnMount>)
        screen.getByRole('button').focus()
        rerender(<FocusOnMount><button>Second</button></FocusOnMount>)
        expect(screen.getByRole('button')).toHaveFocus()
    })
})
