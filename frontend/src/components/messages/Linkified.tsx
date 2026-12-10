import { Fragment } from 'react';

const URL_RE = /(https?:\/\/[^\s<>()]+[^\s<>().,!?:;'"»])/g;

/** Plain text with clickable URLs (no HTML is ever injected). */
export function Linkified({ text }: { text: string }) {
  const parts = text.split(URL_RE);
  return (
    <>
      {parts.map((part, index) =>
        index % 2 === 1 ? (
          <a
            key={index}
            href={part}
            target="_blank"
            rel="noreferrer"
            className="break-all text-accent underline decoration-accent/30 underline-offset-2 hover:decoration-accent"
          >
            {part}
          </a>
        ) : (
          <Fragment key={index}>{part}</Fragment>
        ),
      )}
    </>
  );
}
