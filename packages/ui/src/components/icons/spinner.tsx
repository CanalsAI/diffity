export function ProgressLabel({ children }: { children: React.ReactNode }) {
  return <span className="inline-flex items-center gap-1.5"><Spinner className="size-3 motion-reduce:animate-none" />{children}</span>;
}

export function Spinner(props: { className?: string }) {
  const { className = 'w-3 h-3' } = props;

  return (
    <span className={`inline-block border-2 border-text-muted/40 border-t-transparent rounded-full animate-spin ${className}`} />
  );
}
