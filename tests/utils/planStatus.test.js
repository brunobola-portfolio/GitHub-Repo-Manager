import { describe, it, expect } from 'vitest'
import { planStatusFor } from '../../src/utils/planStatus'

describe('planStatusFor', () => {
    it.each([
        ['Free', 'free', 'current'],
        ['Pro', 'free', null],
        ['Pro', 'pro', 'current'],
        ['Free', 'pro', null],
        ['Pro', 'enterprise', 'included'],
        ['Enterprise', 'enterprise', 'current'],
        ['Enterprise', 'pro', null],
        ['Pro', null, null],
        ['Pro', 'unknown', null],
    ])('%s card for a %s user → %s', (card, mine, expected) => {
        expect(planStatusFor(card, mine)).toBe(expected)
    })
})
