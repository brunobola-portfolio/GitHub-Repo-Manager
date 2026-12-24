import { describe, it, expect } from 'vitest'
import { parseAndSanitizeSvg } from '../../src/utils/sanitizeSvg'

const NS = 'xmlns="http://www.w3.org/2000/svg"'

describe('parseAndSanitizeSvg — accessible name', () => {
    it('names a diagram that has an image role and no name', () => {
        const svg = parseAndSanitizeSvg(`<svg ${NS} role="graphics-document document"><g/></svg>`)
        expect(svg.getAttribute('aria-label')).toBe('Diagram')
    })

    it.each([
        ['aria-label="Login flow"', 'Login flow'],
        ['aria-labelledby="t1"', null],
    ])('keeps the name the diagram declares (%s)', (attr, label) => {
        const svg = parseAndSanitizeSvg(`<svg ${NS} role="img" ${attr}><title id="t1">Login</title></svg>`)
        expect(svg.getAttribute('aria-label')).toBe(label)
    })
})

describe('parseAndSanitizeSvg — unsafe markup', () => {
    it('drops scripts, event handlers and javascript links', () => {
        const svg = parseAndSanitizeSvg(`<svg ${NS} onload="x()"><script>x()</script><a href="javascript:x()"><text onclick="x()">ok</text></a></svg>`)
        const out = svg.outerHTML
        expect(out).toContain('ok')
        expect(out).not.toMatch(/script|onload|onclick/i)
    })
})
