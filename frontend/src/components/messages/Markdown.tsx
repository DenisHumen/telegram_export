import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { cn } from '../../lib/cn';

/** Claude's answers: GFM markdown, links open in a new tab, no raw HTML. */
export function Markdown({ text, className }: { text: string; className?: string }) {
  return (
    <div className={cn('md text-[13px] leading-relaxed text-text', className)}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          a: ({ node: _node, ...props }) => <a {...props} target="_blank" rel="noreferrer" />,
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
}
