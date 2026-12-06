import { useEffect, useId, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { X } from 'lucide-react'

/**
 * Bottom sheet on phones, centred dialog from the md breakpoint up.
 * Closes on Escape or a backdrop tap; locks page scroll while open.
 * On phones the top bar can be dragged: up for full height, down to go back
 * (or to close).
 * Rendered into <body> so a parent with a blur or transform (like the top
 * bar) can't trap it.
 */
// Open sheets, oldest first: Escape closes only the top one, and the page
// can scroll again once the last one has closed.
const openSheets = []
let savedOverflow = ''

const isPhone = () => !window.matchMedia('(min-width: 768px)').matches

export function Sheet({ open, onClose, title, children }) {
  const titleId = useId()
  const panelRef = useRef(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  const [tall, setTall] = useState(false)
  const [dy, setDy] = useState(0)
  const drag = useRef(null)

  useEffect(() => {
    if (!open) return
    const previousFocus = document.activeElement
    const panel = panelRef.current
    const me = {}
    openSheets.push(me)
    const onKey = (e) => { if (e.key === 'Escape' && openSheets.at(-1) === me) onCloseRef.current() }
    document.addEventListener('keydown', onKey)
    if (openSheets.length === 1) savedOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    // Move focus inside, unless a field already took it with autoFocus.
    if (!panelRef.current?.contains(document.activeElement)) panelRef.current?.focus()
    return () => {
      document.removeEventListener('keydown', onKey)
      openSheets.splice(openSheets.indexOf(me), 1)
      if (openSheets.length === 0) document.body.style.overflow = savedOverflow
      // Give focus back, unless something else (like a sheet opened from this
      // one, with its field already focused) has it now.
      const now = document.activeElement
      if (!now || now === document.body || panel?.contains(now)) previousFocus?.focus?.()
      setTall(false)
      setDy(0)
      drag.current = null
    }
  }, [open])

  if (!open) return null

  const onPointerDown = (e) => {
    if (e.button > 0 || e.target.closest('button') || !isPhone()) return
    drag.current = { y: e.clientY, height: panelRef.current.offsetHeight, dy: 0 }
    e.currentTarget.setPointerCapture(e.pointerId)
  }
  const onPointerMove = (e) => {
    if (!drag.current) return
    drag.current.dy = e.clientY - drag.current.y
    setDy(drag.current.dy)
  }
  const onPointerUp = () => {
    if (!drag.current) return
    const moved = drag.current.dy
    drag.current = null
    setDy(0)
    if (moved < -40) setTall(true)
    else if (moved > 80) {
      if (tall) setTall(false)
      else onClose()
    }
  }

  // While dragging: up makes it taller (to the top), down slides it down.
  const dragging = drag.current !== null
  const style = !dragging ? undefined
    : dy < 0 ? { height: `min(${drag.current.height - dy}px, 92dvh)`, transition: 'none' }
    : { transform: `translateY(${dy}px)`, transition: 'none' }

  return createPortal(
    <div className="fixed inset-0 z-50 flex items-end justify-center md:items-center md:p-6">
      <div className="absolute inset-0 animate-fade-in bg-black/50 backdrop-blur-[2px]" onClick={onClose} aria-hidden="true" />
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        style={style}
        className={`relative max-h-[92dvh] w-full animate-sheet-in overflow-y-auto rounded-t-[1.75rem] bg-surface px-5 pb-[calc(1.25rem+env(safe-area-inset-bottom))] shadow-float outline-none focus-visible:ring-0 transition-[height,transform] duration-200 md:max-w-md md:animate-pop-in md:rounded-3xl md:p-6 ${tall ? 'max-md:h-[92dvh]' : ''}`}
      >
        {/* The handle and title stay on top while the list scrolls, and drag the sheet. */}
        <div
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerUp}
          className="sticky top-0 z-10 -mx-5 mb-3 touch-none bg-surface px-5 pb-2 pt-2 md:static md:mx-0 md:mb-5 md:touch-auto md:p-0"
        >
          <div className="mx-auto mb-2 h-1.5 w-10 rounded-full bg-line md:hidden" aria-hidden="true" />
          <div className="flex items-center justify-between gap-4">
            <h2 id={titleId} className="text-lg font-bold tracking-tight">{title}</h2>
            <button
              type="button"
              onClick={onClose}
              className="-mr-2 flex h-10 w-10 items-center justify-center rounded-full text-muted transition hover:bg-sunken hover:text-ink"
              aria-label="Close"
            >
              <X className="h-5 w-5" />
            </button>
          </div>
        </div>
        {children}
      </div>
    </div>,
    document.body,
  )
}
