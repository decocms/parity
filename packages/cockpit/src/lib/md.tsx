import type { ReactNode } from "react";

/**
 * The little Markdown agents write in chat — **bold**, `code`, `- ` lists, `#` headings — as React
 * nodes. Never innerHTML: the text is a transcript, and a transcript quotes whatever a page or a
 * tool printed. Anything else stays as the text it is.
 */
function inline(text: string, key: string): ReactNode[] {
  const out: ReactNode[] = [];
  const re = /\*\*([^*]+)\*\*|`([^`]+)`/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let i = 0;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    out.push(
      m[1] !== undefined ? (
        <strong key={`${key}-${i++}`}>{m[1]}</strong>
      ) : (
        <code key={`${key}-${i++}`} className="rounded bg-muted px-1 font-mono text-[0.85em]">
          {m[2]}
        </code>
      ),
    );
    last = re.lastIndex;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

export function Md({ text }: { text: string }) {
  const blocks: ReactNode[] = [];
  let list: ReactNode[] = [];
  const flush = () => {
    if (list.length) blocks.push(<ul key={`ul-${blocks.length}`} className="ml-5 list-disc space-y-1">{list}</ul>);
    list = [];
  };
  text.split("\n").forEach((line, n) => {
    const li = /^\s*[-*]\s+(.*)$/.exec(line);
    if (li) return void list.push(<li key={n}>{inline(li[1] as string, `l${n}`)}</li>);
    flush();
    const h = /^#{1,6}\s+(.*)$/.exec(line);
    if (h) return void blocks.push(<p key={n} className="font-semibold">{inline(h[1] as string, `h${n}`)}</p>);
    if (!line.trim()) return void blocks.push(<div key={n} className="h-2" />);
    blocks.push(<p key={n}>{inline(line, `p${n}`)}</p>);
  });
  flush();
  return <div className="space-y-0.5 break-words">{blocks}</div>;
}
