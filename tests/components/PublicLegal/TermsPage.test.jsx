import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import TermsPage from '../../../src/components/PublicLegal/TermsPage.jsx'
import { resetSupportCache } from '../../../src/utils/supportContact.js'

/*
 * Until now the only terms were docs/LICENSE-COMMERCIAL.md on GitHub, which
 * describes what a subscription adds and admits in its own last paragraph that
 * it is standing in for a page that does not exist. These assertions pin the
 * clauses that make this a consumer-facing contract rather than a licence
 * summary — anyone rewording the page has to keep them true.
 */
describe('TermsPage — what a buyer must be told before paying', () => {
    // In Portugal only certified invoicing software issues a valid invoice,
    // so the Stripe receipt is not one and the page must not say Stripe
    // issues it.
    it('says BolaLabs sends the invoice, not Stripe', () => {
        const { container } = render(<TermsPage />)
        const text = container.textContent.replace(/\s+/g, ' ')
        expect(text).toContain('BolaLabs sends the invoice for each payment by e-mail')
        expect(text).not.toMatch(/Stripe[^.]*issues the invoice/)
    })

    it('names the counterparty and a working contact', () => {
        render(<TermsPage />)
        expect(screen.getByRole('heading', { level: 1, name: /terms of service/i })).toBeInTheDocument()
        expect(screen.getAllByText(/BolaLabs, Portugal, Europe/).length).toBeGreaterThan(0)
        expect(screen.getAllByRole('link', { name: /suporte@bolalabs\.pt/i })[0])
            .toHaveAttribute('href', 'mailto:suporte@bolalabs.pt')
    })

    it('states the price in the currency the checkout actually charges', () => {
        render(<TermsPage />)
        expect(screen.getByText(/€19 per month/i)).toBeInTheDocument()
        expect(screen.getByText(/charged in euros/i)).toBeInTheDocument()
    })

    it('grants the 14-day withdrawal right outright, and says why it is not waived', () => {
        // It can be waived for a digital service, but only by asking the buyer
        // to consent to immediate performance at checkout — which this
        // checkout does not do. A page that claimed the waiver would be
        // claiming a consent nobody collected.
        render(<TermsPage />)
        expect(screen.getByText(/14 days from the day you subscribe to change your mind/i)).toBeInTheDocument()
        expect(screen.getByText(/not waived here/i)).toBeInTheDocument()
    })

    it('says how to cancel, and that cancelling does not cut the paid period short', () => {
        render(<TermsPage />)
        expect(screen.getByText(/Settings → License & Plan → Manage/)).toBeInTheDocument()
        expect(screen.getByText(/does not cut\s+off the period you already paid for/i)).toBeInTheDocument()
    })

    it('states that the price excludes VAT and how it is decided, now that checkout calculates it', () => {
        // Until 20 September 2026 this page deliberately said nothing about
        // VAT, because nothing calculated it. Stripe Tax is now registered
        // (PT + OSS) and the checkout collects the billing address and VAT id,
        // so the page states the rule the checkout applies.
        render(<TermsPage />)
        expect(screen.getByText(/excluding\s+VAT/i)).toBeInTheDocument()
        expect(screen.getByText(/reverse-charge/i)).toBeInTheDocument()
    })

    it('offers the optional model withdrawal form, addressed to a working contact', () => {
        render(<TermsPage />)
        expect(screen.getByText(/withdraw from my\/our \(\*\) contract/i)).toBeInTheDocument()
        expect(screen.getByText(/To: BolaLabs, Portugal, Europe/)).toBeInTheDocument()
        expect(screen.getByText(/Using it is\s+optional/i)).toBeInTheDocument()
    })

    it('does not imply a VAT rate the checkout cannot calculate for Madeira or the Azores', () => {
        // Stripe Tax excludes both regions, so a buyer there is charged no VAT
        // unless the operator adds manual rules. The page must not promise a rate.
        render(<TermsPage />)
        expect(screen.getByText(/does not calculate the\s+regional rates of Madeira or the Azores/i)).toBeInTheDocument()
    })

    it('does not say paid plans unlock no features while Enterprise gates the audit log', () => {
        render(<TermsPage />)
        expect(screen.getByText(/Pro never buys a\s+product feature/i)).toBeInTheDocument()
        expect(screen.getByText(/audit log with export/i)).toBeInTheDocument()
    })

    it('carries no uptime promise it cannot keep, and points at the status page', () => {
        render(<TermsPage />)
        expect(screen.getByText(/no uptime guarantee/i)).toBeInTheDocument()
        expect(screen.getByRole('link', { name: '/status' })).toHaveAttribute('href', '/status')
    })

    it('keeps the liability and governing-law wording already published on bolalabs.pt', () => {
        render(<TermsPage />)
        expect(screen.getByText(/limited to the amount you actually paid/i)).toBeInTheDocument()
        expect(screen.getByText(/cannot be excluded or limited by law/i)).toBeInTheDocument()
        expect(screen.getByText(/courts of the district of Lisbon/i)).toBeInTheDocument()
    })

    it('links the privacy policy rather than restating it', () => {
        render(<TermsPage />)
        expect(screen.getByRole('link', { name: /privacy policy/i })).toHaveAttribute('href', '/privacy')
    })

    it('titles the document as itself, not as the application', () => {
        render(<TermsPage />)
        expect(document.title).toBe('Terms of service — GitHub Repo Manager')
    })
})

describe('TermsPage — the complaints book', () => {
    const setShell = (support) => {
        document.head.querySelectorAll('meta[name="grm-support"]').forEach((m) => m.remove())
        if (support) {
            const meta = document.createElement('meta')
            meta.setAttribute('name', 'grm-support')
            meta.setAttribute('content', JSON.stringify(support))
            document.head.appendChild(meta)
        }
        resetSupportCache()
    }

    it('points to the official complaints book on the BolaLabs instance', () => {
        setShell({ complaintsBookUrl: 'https://www.livroreclamacoes.pt/Inicio/' })
        render(<TermsPage />)
        expect(screen.getByRole('link', { name: 'Livro de Reclamações' }))
            .toHaveAttribute('href', 'https://www.livroreclamacoes.pt/Inicio/')
        setShell(null)
    })

    it('leaves it out when the instance has no entry of its own', () => {
        setShell(null)
        render(<TermsPage />)
        expect(screen.queryByRole('link', { name: /livro de reclama/i })).toBeNull()
    })
})
