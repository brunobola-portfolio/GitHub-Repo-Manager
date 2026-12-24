import { useEffect, useRef } from 'react'

/**
 * Container that takes focus when it appears.
 *
 * For a view that replaces the one holding the control that opened it: that
 * control is gone, the browser drops focus on <body>, and a keyboard or
 * screen-reader user has to start again from the top of the page.
 */
export function FocusOnMount({ children, className = '', ...rest }) {
    const ref = useRef(null)
    useEffect(() => { ref.current?.focus({ preventScroll: true }) }, [])
    return (
        <div ref={ref} tabIndex={-1} className={`outline-none ${className}`.trim()} {...rest}>
            {children}
        </div>
    )
}
