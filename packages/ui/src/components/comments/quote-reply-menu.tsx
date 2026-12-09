import { useEffect, useRef, useState } from 'react';
import { EllipsisIcon } from '../icons/ellipsis-icon';

export function QuoteReplyMenu({ body, onQuote }: { body: string; onQuote: (text: string) => void }) {
  const [open, setOpen] = useState(false);
  const selected = useRef('');
  const container = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    function outside(event: PointerEvent) {
      if (!container.current?.contains(event.target as Node)) setOpen(false);
    }
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [open]);

  return <div ref={container} className="relative ml-auto" onBlur={event => {
    if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
  }} onKeyDown={event => {
    if (event.key === 'Escape' && open) {
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      trigger.current?.focus();
    }
  }}>
    <button ref={trigger} type="button" aria-label="Comment options" aria-expanded={open}
      className="rounded p-1 text-text-muted hover:bg-hover hover:text-text"
      onClick={event => {
        const selection = window.getSelection();
        const content = event.currentTarget.closest('header')?.nextElementSibling;
        if (selection?.rangeCount && content?.contains(selection.getRangeAt(0).commonAncestorContainer)) {
          selected.current = selection.toString().trim();
        } else selected.current = '';
        setOpen(!open);
      }}
      onMouseDown={event => event.preventDefault()}>
      <EllipsisIcon className="size-4" />
    </button>
    {open && <div className="absolute right-0 top-full z-20 mt-1 w-max rounded-md border border-border bg-bg-secondary p-1 text-text shadow-lg">
      <button autoFocus type="button" className="rounded px-3 py-1.5 text-sm hover:bg-hover"
        onClick={() => { setOpen(false); onQuote(selected.current || body); }}>Quote reply</button>
    </div>}
  </div>;
}
